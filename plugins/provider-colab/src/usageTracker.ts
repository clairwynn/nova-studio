import type { ComputeAccount, ComputeSession } from '@nova/plugin-sdk';
import type { AccountStore } from './accountStore.js';
import { hardwareRateKey, type ColabLedgerStore, type ManagedSessionRecord } from './ledger.js';

/** Published Colab fallback hourly CU rates (verified against Colab pricing). */
export const PUBLISHED_RATES_CU_PER_HOUR: Record<string, number> = {
  'CPU:STD': 0.08,
  'CPU:HIGH': 0.26,
  'T4:STD': 1.07,
  'T4:HIGH': 1.41,
  L4: 1.54,
  G4: 11.2,
  'A100:40G': 9.59,
  'A100:80G': 13.1,
  H100: 18.05,
  V5E1: 2.92,
  V6E1: 4.08,
};

export const USAGE_STALE_AFTER_MS = 5 * 60 * 1000;
const MEASURE_HOLD_MS = 120_000;
const HISTORY_CAPACITY = 120;
const VANISH_GRACE_MS = 15_000;
const MAX_SPEND_TICK_HOURS = 24;

export interface AccountUsageSnapshot {
  accountId: string;
  balanceCu: number | null;
  burnRateCuPerHour: number | null;
  assignmentsCount: number;
  etaHours: number | null;
  updatedAt: number | null;
  stale: boolean;
  history: { ts: number; balanceCu: number; rate: number }[];
}

export interface RemoteAssignment {
  endpoint: string;
  accelerator: string;
  variant: string;
  shape: string;
  proxyHost: string | null;
}

export interface CliSessionEntry {
  name: string;
  endpoint: string;
  createdAt?: string;
}

export function extractRegionFromProxyHost(proxyHost?: string | null): string | undefined {
  if (!proxyHost) return undefined;
  const m = proxyHost.match(/\.([a-z]+-[a-z0-9]+\d)\.prod\./i);
  return m ? m[1] : undefined;
}

export function normalizeHardwareName(raw: string, variant?: string): string {
  const up = (raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (up.includes('H100')) return 'H100';
  if (up.includes('A100')) return 'A100';
  if (up.includes('L4')) return 'L4';
  if (up.includes('G4')) return 'G4';
  if (up.includes('T4')) return 'T4';
  if (up.includes('V6E1')) return 'V6E1';
  if (up.includes('V5E1')) return 'V5E1';
  if ((variant || '').toUpperCase().includes('TPU')) return 'V5E1';
  if (!up || up === 'NONE' || up === 'CPU') return 'CPU';
  return up;
}

export function getFallbackRateCuPerHour(
  hardware: string,
  highMem: boolean,
  vramMib: number | undefined,
  getMeasured: (key: string) => number | null,
): number {
  const key = hardwareRateKey(hardware, highMem, vramMib);
  const measured = getMeasured(key);
  if (measured !== null && measured > 0) return measured;
  return PUBLISHED_RATES_CU_PER_HOUR[key] ?? 1.5;
}

export interface RateAttributionInput {
  accountRateCuPerHour: number | null;
  sessions: { id: string; hardware: string; highMem: boolean; vramMib?: number; unmanaged: boolean }[];
  getMeasured: (key: string) => number | null;
}

export function attributeSessionRates(input: RateAttributionInput): Map<string, number> {
  const out = new Map<string, number>();
  if (input.sessions.length === 0) return out;
  const weights = input.sessions.map((s) => ({
    id: s.id,
    w: getFallbackRateCuPerHour(s.hardware, s.highMem, s.vramMib, input.getMeasured),
  }));
  const sumW = weights.reduce((acc, x) => acc + x.w, 0);
  if (input.accountRateCuPerHour !== null && input.accountRateCuPerHour > 0 && sumW > 0) {
    for (const item of weights) {
      out.set(item.id, Math.round(((item.w / sumW) * input.accountRateCuPerHour) * 100) / 100);
    }
  } else {
    for (const item of weights) {
      out.set(item.id, item.w);
    }
  }
  return out;
}

/**
 * Pure spend accumulator step: advances `estimatedSpendCu` and ALWAYS advances `lastSpendTickMs`,
 * even across gaps > 1 hour (capped at MAX_SPEND_TICK_HOURS so cost guards never freeze).
 */
export function advanceManagedSpend(opts: {
  estimatedSpendCu: number;
  lastSpendTickMs: number;
  rateCuPerHour: number;
  nowMs: number;
}): { estimatedSpendCu: number; lastSpendTickMs: number; changed: boolean } {
  const dtHours = Math.max(0, (opts.nowMs - opts.lastSpendTickMs) / 3_600_000);
  if (dtHours <= 0 || opts.rateCuPerHour <= 0) {
    return {
      estimatedSpendCu: opts.estimatedSpendCu,
      lastSpendTickMs: opts.lastSpendTickMs,
      changed: false,
    };
  }
  const boundedHours = Math.min(dtHours, MAX_SPEND_TICK_HOURS);
  const nextSpend = Math.round((opts.estimatedSpendCu + boundedHours * opts.rateCuPerHour) * 1000) / 1000;
  return {
    estimatedSpendCu: nextSpend,
    lastSpendTickMs: opts.nowMs,
    changed: true,
  };
}

interface UsageRefresh {
  accounts: ComputeAccount[];
  sessions: ComputeSession[];
  sessionsFresh: boolean;
}

export class UsageTracker {
  private readonly usageByAccount = new Map<string, AccountUsageSnapshot>();
  private readonly assignmentsByAccount = new Map<string, RemoteAssignment[]>();
  private readonly cliSessionsByEndpoint = new Map<string, CliSessionEntry>();
  private readonly steadyMeasure = new Map<string, { rate: number; sinceMs: number }>();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private inflightRefresh: Promise<UsageRefresh> | null = null;
  private disposed = false;

  constructor(
    private readonly accounts: AccountStore,
    private readonly ledger: ColabLedgerStore,
    private readonly providerId: string,
    private readonly onRefreshed: () => Promise<void> | void,
  ) {}

  start(): void {
    this.disposed = false;
    this.scheduleNext(1_500);
  }

  dispose(): void {
    this.disposed = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  purgeAccount(accountId: string): void {
    this.usageByAccount.delete(accountId);
    this.assignmentsByAccount.delete(accountId);
    for (const k of Array.from(this.steadyMeasure.keys())) {
      if (k.startsWith(`${accountId}:`)) this.steadyMeasure.delete(k);
    }
  }

  removeEndpoint(accountId: string, endpoint: string): void {
    const list = this.assignmentsByAccount.get(accountId);
    if (list) {
      this.assignmentsByAccount.set(
        accountId,
        list.filter((a) => a.endpoint !== endpoint),
      );
    }
    this.cliSessionsByEndpoint.delete(endpoint);
  }

  reschedule(): void {
    if (!this.disposed) this.scheduleNext();
  }

  getAccountUsage(accountId: string): AccountUsageSnapshot | null {
    const snap = this.usageByAccount.get(accountId);
    if (!snap) return null;
    const stale = snap.stale || (snap.updatedAt !== null && Date.now() - snap.updatedAt > USAGE_STALE_AFTER_MS);
    return { ...snap, stale, history: [...snap.history] };
  }

  getAssignments(accountId: string): RemoteAssignment[] {
    return [...(this.assignmentsByAccount.get(accountId) ?? [])];
  }

  async refreshAll(requireFresh = false): Promise<UsageRefresh> {
    while (this.inflightRefresh) {
      if (!requireFresh) return this.inflightRefresh;
      await this.inflightRefresh.catch(() => {});
    }
    const task = this.refreshAllImpl().finally(() => {
      if (this.inflightRefresh === task) this.inflightRefresh = null;
    });
    this.inflightRefresh = task;
    return task;
  }

  private async refreshAllImpl(): Promise<UsageRefresh> {
    if (this.accounts.isOAuthInProgress()) {
      this.scheduleNext();
      return { ...this.buildAccountsAndSessions(), sessionsFresh: false };
    }
    if (!this.accounts.getActiveAccountId() && this.accounts.listSaved().length > 0) {
      await this.accounts.syncSlotStatus().catch(() => {});
    }
    const saved = this.accounts.listSaved();
    const activeAccountId = this.accounts.getActiveAccountId();
    if (saved.length === 0) {
      this.scheduleNext();
      // The provider certifies a known empty setup after checking local account and ledger state.
      return { accounts: [], sessions: [], sessionsFresh: false };
    }
    const ids = saved.map((a) => a.id);
    const queryStartMs = Date.now();
    const [usageRes, assignRes, cliSessRes] = await Promise.all([
      this.accounts.callHelper<{
        accounts?: { id: string; ok: boolean; balance?: number; rate?: number; assignments?: number }[];
      }>('usage', ids, undefined, 30_000),
      this.accounts.callHelper<{
        accounts?: {
          id: string;
          ok: boolean;
          assignments?: {
            endpoint: string;
            accelerator: string;
            variant: string;
            shape: string;
            proxy_host: string | null;
          }[];
        }[];
      }>('assignments', ids, undefined, 30_000),
      this.accounts
        .callHelper<{ sessions?: { name?: string; endpoint?: string; created_at?: string; created_epoch?: number }[] }>(
          'cli-sessions',
          [],
          undefined,
          10_000,
        )
        .catch(() => ({ ok: false as const })),
    ]);

    const now = Date.now();
    if (cliSessRes.ok && Array.isArray(cliSessRes.data?.sessions)) {
      this.cliSessionsByEndpoint.clear();
      for (const s of cliSessRes.data.sessions) {
        if (s.endpoint && s.name) {
          const createdAt =
            s.created_at ??
            (typeof s.created_epoch === 'number' && Number.isFinite(s.created_epoch)
              ? new Date(s.created_epoch * 1000).toISOString()
              : undefined);
          this.cliSessionsByEndpoint.set(s.endpoint, {
            name: s.name,
            endpoint: s.endpoint,
            createdAt,
          });
        }
      }
    }

    if (usageRes.ok && Array.isArray(usageRes.data?.accounts)) {
      for (const item of usageRes.data.accounts) {
        const prev = this.usageByAccount.get(item.id);
        if (item.ok && typeof item.balance === 'number') {
          const rate = typeof item.rate === 'number' ? item.rate : 0;
          const etaHours = rate > 0.01 ? Math.round((item.balance / rate) * 10) / 10 : null;
          const history = [
            ...(prev?.history ?? []).slice(-(HISTORY_CAPACITY - 1)),
            { ts: now, balanceCu: item.balance, rate },
          ];
          this.usageByAccount.set(item.id, {
            accountId: item.id,
            balanceCu: item.balance,
            burnRateCuPerHour: rate,
            assignmentsCount: item.assignments ?? 0,
            etaHours,
            updatedAt: now,
            stale: false,
            history,
          });
        } else if (prev) {
          this.usageByAccount.set(item.id, { ...prev, stale: true });
        }
      }
    }

    const liveEndpoints = new Set<string>();
    const queriedOkAccounts = new Set<string>();
    const assignmentRows = assignRes.ok && Array.isArray(assignRes.data?.accounts) ? assignRes.data.accounts : [];
    for (const accountId of ids) {
      const rows = assignmentRows.filter((item) => item.id === accountId);
      const assignments = rows.length === 1 && rows[0]?.ok === true ? rows[0].assignments : undefined;
      if (!Array.isArray(assignments) || assignments.some((item) =>
        !item || typeof item.endpoint !== 'string' || !item.endpoint.trim() ||
        typeof item.accelerator !== 'string' || typeof item.variant !== 'string' || typeof item.shape !== 'string') ||
          new Set(assignments.map((item) => item.endpoint)).size !== assignments.length) continue;
      queriedOkAccounts.add(accountId);
      const mapped: RemoteAssignment[] = assignments.map((item) => ({
        endpoint: item.endpoint,
        accelerator: normalizeHardwareName(item.accelerator, item.variant),
        variant: item.variant,
        shape: item.shape,
        proxyHost: item.proxy_host,
      }));
      this.assignmentsByAccount.set(accountId, mapped);
      for (const item of mapped) liveEndpoints.add(`${accountId}:${item.endpoint}`);
    }

    // Reconcile only accounts with a valid list from this request.
    for (const m of this.ledger.listManaged()) {
      if (
        queriedOkAccounts.has(m.accountId) &&
        m.startedAtMs < queryStartMs - VANISH_GRACE_MS &&
        !liveEndpoints.has(`${m.accountId}:${m.endpoint}`)
      ) {
        this.ledger.markEnded(m.endpoint, 'vanished', m.accountId);
      }
    }

    this.tickSpendAndRates(now);
    if (this.disposed) {
      return { ...this.buildAccountsAndSessions(), sessionsFresh: false };
    }
    this.scheduleNext();
    await this.onRefreshed();
    const currentIds = this.accounts.listSaved().map((account) => account.id);
    const sessionsFresh = !this.disposed && !this.accounts.isOAuthInProgress() &&
      this.accounts.getActiveAccountId() === activeAccountId && currentIds.length === ids.length &&
      currentIds.every((id) => queriedOkAccounts.has(id)) && assignmentRows.length === ids.length &&
      queriedOkAccounts.size === ids.length;
    return { ...this.buildAccountsAndSessions(), sessionsFresh };
  }

  /**
   * Mutates ledger spend accumulation & steady-state measured rates once per refresh tick
   * (never called during read-only view construction).
   */
  private tickSpendAndRates(now: number): void {
    const saved = this.accounts.listSaved();
    const managedAll = this.ledger.listManaged();

    for (const acc of saved) {
      const snap = this.getAccountUsage(acc.id);
      const assignments = this.assignmentsByAccount.get(acc.id) ?? [];
      const managedForAcc = managedAll.filter((m) => m.accountId === acc.id);
      const managedByEp = new Map<string, ManagedSessionRecord>(managedForAcc.map((m) => [m.endpoint, m]));

      const rawList = assignments.map((a) => {
        const m = managedByEp.get(a.endpoint);
        const highMem = m ? m.highMem : a.shape.toUpperCase().includes('HIGH');
        return {
          assignment: a,
          managed: m ?? null,
          id: m ? m.name : a.endpoint,
          hardware: m ? m.hardware : a.accelerator,
          highMem,
          vramMib: m?.vramMib,
          unmanaged: !m,
        };
      });

      if (rawList.length === 1 && rawList[0]!.managed && snap && !snap.stale && (snap.burnRateCuPerHour ?? 0) > 0.05) {
        const only = rawList[0]!;
        const key = hardwareRateKey(only.hardware, only.highMem, only.vramMib);
        const steadyKey = `${acc.id}:${key}`;
        const curRate = snap.burnRateCuPerHour!;
        const prevSteady = this.steadyMeasure.get(steadyKey);
        if (prevSteady && Math.abs(prevSteady.rate - curRate) < 0.05) {
          if (now - prevSteady.sinceMs >= MEASURE_HOLD_MS) {
            this.ledger.setMeasuredRate(key, curRate);
          }
        } else {
          this.steadyMeasure.set(steadyKey, { rate: curRate, sinceMs: now });
        }
      } else if (rawList.length !== 1) {
        for (const k of Array.from(this.steadyMeasure.keys())) {
          if (k.startsWith(`${acc.id}:`)) this.steadyMeasure.delete(k);
        }
      }

      const rateMap = attributeSessionRates({
        accountRateCuPerHour: snap && !snap.stale ? snap.burnRateCuPerHour : null,
        sessions: rawList.map((r) => ({
          id: r.id,
          hardware: r.hardware,
          highMem: r.highMem,
          vramMib: r.vramMib,
          unmanaged: r.unmanaged,
        })),
        getMeasured: (k) => this.ledger.getMeasuredRate(k),
      });

      for (const item of rawList) {
        if (!item.managed) continue;
        const rate = rateMap.get(item.id) ?? 0;
        const next = advanceManagedSpend({
          estimatedSpendCu: item.managed.estimatedSpendCu,
          lastSpendTickMs: item.managed.lastSpendTickMs,
          rateCuPerHour: rate,
          nowMs: now,
        });
        if (next.changed) {
          this.ledger.patchManaged(
            item.managed.endpoint,
            { estimatedSpendCu: next.estimatedSpendCu, lastSpendTickMs: next.lastSpendTickMs },
            acc.id,
          );
        }
      }
    }
  }

  /**
   * Pure read-only snapshot builder (performs zero disk writes).
   */
  buildAccountsAndSessions(): { accounts: ComputeAccount[]; sessions: ComputeSession[] } {
    const saved = this.accounts.listSaved();
    const activeId = this.accounts.getActiveAccountId();
    const managedAll = this.ledger.listManaged();

    const accounts: ComputeAccount[] = saved.map((a) => {
      const snap = this.getAccountUsage(a.id);
      return {
        id: a.id,
        label: a.email,
        email: a.email,
        active: a.id === activeId,
        balanceCu: snap?.balanceCu ?? null,
        burnRateCuPerHour: snap?.burnRateCuPerHour ?? null,
        etaHours: snap?.etaHours ?? null,
        assignmentsCount: snap?.assignmentsCount ?? 0,
        usageStale: snap?.stale ?? false,
        usageUpdatedAt: snap?.updatedAt ?? null,
      };
    });

    const sessions: ComputeSession[] = [];
    for (const acc of saved) {
      const snap = this.getAccountUsage(acc.id);
      const assignments = this.assignmentsByAccount.get(acc.id) ?? [];
      const managedForAcc = managedAll.filter((m) => m.accountId === acc.id);
      const managedByEp = new Map<string, ManagedSessionRecord>(managedForAcc.map((m) => [m.endpoint, m]));

      const rawList = assignments.map((a) => {
        const m = managedByEp.get(a.endpoint);
        const cli = !m ? this.cliSessionsByEndpoint.get(a.endpoint) : undefined;
        const highMem = m ? m.highMem : a.shape.toUpperCase().includes('HIGH');
        return {
          assignment: a,
          managed: m ?? null,
          cli,
          id: m ? m.name : cli ? cli.name : a.endpoint,
          hardware: m ? m.hardware : a.accelerator,
          highMem,
          vramMib: m?.vramMib,
          unmanaged: !m,
        };
      });

      const rateMap = attributeSessionRates({
        accountRateCuPerHour: snap && !snap.stale ? snap.burnRateCuPerHour : null,
        sessions: rawList.map((r) => ({
          id: r.id,
          hardware: r.hardware,
          highMem: r.highMem,
          vramMib: r.vramMib,
          unmanaged: r.unmanaged,
        })),
        getMeasured: (k) => this.ledger.getMeasuredRate(k),
      });

      for (const item of rawList) {
        const rate = rateMap.get(item.id) ?? null;
        const spendCu = item.managed ? Math.round(item.managed.estimatedSpendCu * 100) / 100 : undefined;
        sessions.push({
          id: item.id,
          name: item.managed ? item.managed.name : item.cli ? item.cli.name : item.assignment.endpoint,
          providerId: this.providerId,
          accountId: acc.id,
          accountEmail: acc.email,
          hardware: item.hardware,
          gpuName: item.managed?.gpuName ?? item.hardware,
          vramMib: item.vramMib,
          region: item.managed?.region ?? extractRegionFromProxyHost(item.assignment.proxyHost),
          highMem: item.highMem,
          unmanaged: item.unmanaged,
          driveMounted: item.managed?.driveMounted ?? false,
          status: 'running',
          endpoint: item.assignment.endpoint,
          startedAt: item.managed ? new Date(item.managed.startedAtMs).toISOString() : item.cli?.createdAt,
          estimatedRateCuPerHour: rate,
          estimatedSpendCu: spendCu,
          autoStopAt: item.managed?.autoStopAtMs ?? null,
          watchdogArmed: item.managed?.watchdogArmed ?? false,
          guardWarnings: item.managed?.guardWarnings ?? [],
        });
      }
    }

    return { accounts, sessions };
  }

  private scheduleNext(overrideMs?: number): void {
    if (this.disposed) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    const defs = this.ledger.getDefaults();
    const hasUnmanaged = Array.from(this.assignmentsByAccount.values()).some((list) => list.length > 0);
    const hasLive = this.ledger.listManaged().length > 0 || hasUnmanaged;
    const delayMs = overrideMs ?? (hasLive ? defs.usagePollActiveSec * 1000 : defs.usagePollIdleSec * 1000);
    this.pollTimer = setTimeout(() => {
      void this.refreshAll().catch(() => {
        this.scheduleNext();
      });
    }, delayMs);
  }
}
