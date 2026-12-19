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

export function extractRegionFromProxyHost(proxyHost?: string | null): string | undefined {
  if (!proxyHost) return undefined;
  // Example: 8080-m-s-abc123-b.us-west1.prod.r.colab.dev -> us-west1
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

/**
 * Attributes account-level total burn rate across running sessions using measured/published weights.
 */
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

export class UsageTracker {
  private readonly usageByAccount = new Map<string, AccountUsageSnapshot>();
  private readonly assignmentsByAccount = new Map<string, RemoteAssignment[]>();
  private readonly steadyMeasure = new Map<string, { rate: number; sinceMs: number }>();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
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

  getAccountUsage(accountId: string): AccountUsageSnapshot | null {
    const snap = this.usageByAccount.get(accountId);
    if (!snap) return null;
    const stale = snap.stale || (snap.updatedAt !== null && Date.now() - snap.updatedAt > USAGE_STALE_AFTER_MS);
    return { ...snap, stale, history: [...snap.history] };
  }

  getAssignments(accountId: string): RemoteAssignment[] {
    return [...(this.assignmentsByAccount.get(accountId) ?? [])];
  }

  async refreshAll(): Promise<{ accounts: ComputeAccount[]; sessions: ComputeSession[] }> {
    const saved = this.accounts.listSaved();
    if (saved.length === 0) {
      return { accounts: [], sessions: [] };
    }
    const ids = saved.map((a) => a.id);
    const [usageRes, assignRes] = await Promise.all([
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
    ]);

    const now = Date.now();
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
    if (assignRes.ok && Array.isArray(assignRes.data?.accounts)) {
      for (const item of assignRes.data.accounts) {
        if (!item.ok || !Array.isArray(item.assignments)) continue;
        const mapped: RemoteAssignment[] = item.assignments.map((a) => ({
          endpoint: a.endpoint,
          accelerator: normalizeHardwareName(a.accelerator, a.variant),
          variant: a.variant,
          shape: a.shape,
          proxyHost: a.proxy_host,
        }));
        this.assignmentsByAccount.set(item.id, mapped);
        for (const m of mapped) liveEndpoints.add(`${item.id}:${m.endpoint}`);
      }
    }

    // Reconcile vanished ledger records only for accounts whose assignment query succeeded
    const queriedOkAccounts = new Set(
      (assignRes.data?.accounts ?? []).filter((a) => a.ok).map((a) => a.id),
    );
    for (const m of this.ledger.listManaged()) {
      if (queriedOkAccounts.has(m.accountId) && !liveEndpoints.has(`${m.accountId}:${m.endpoint}`)) {
        this.ledger.markEnded(m.endpoint, 'vanished', m.accountId);
      }
    }

    const built = this.buildAccountsAndSessions(now);
    this.scheduleNext();
    await this.onRefreshed();
    return built;
  }

  buildAccountsAndSessions(now = Date.now()): { accounts: ComputeAccount[]; sessions: ComputeSession[] } {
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

      // Auto-measure steady-state hardware rate when single managed session runs alone
      if (rawList.length === 1 && rawList[0]!.managed && snap && !snap.stale && (snap.burnRateCuPerHour ?? 0) > 0.05) {
        const only = rawList[0]!;
        const key = hardwareRateKey(only.hardware, only.highMem, only.vramMib);
        const curRate = snap.burnRateCuPerHour!;
        const prevSteady = this.steadyMeasure.get(key);
        if (prevSteady && Math.abs(prevSteady.rate - curRate) < 0.05) {
          if (now - prevSteady.sinceMs >= MEASURE_HOLD_MS) {
            this.ledger.setMeasuredRate(key, curRate);
          }
        } else {
          this.steadyMeasure.set(key, { rate: curRate, sinceMs: now });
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
        const rate = rateMap.get(item.id) ?? null;
        let spendCu = item.managed?.estimatedSpendCu ?? 0;
        if (item.managed && rate !== null && rate > 0) {
          const dtHours = Math.max(0, (now - item.managed.lastSpendTickMs) / 3_600_000);
          if (dtHours > 0 && dtHours < 1) {
            spendCu = Math.round((spendCu + dtHours * rate) * 1000) / 1000;
            this.ledger.patchManaged(
              item.managed.endpoint,
              { estimatedSpendCu: spendCu, lastSpendTickMs: now },
              acc.id,
            );
          }
        }
        sessions.push({
          id: item.id,
          name: item.managed ? item.managed.name : item.assignment.endpoint,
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
          startedAt: item.managed ? new Date(item.managed.startedAtMs).toISOString() : undefined,
          estimatedRateCuPerHour: rate,
          estimatedSpendCu: Math.round(spendCu * 100) / 100,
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
    const hasLive = this.ledger.listManaged().length > 0;
    const delayMs = overrideMs ?? (hasLive ? defs.usagePollActiveSec * 1000 : defs.usagePollIdleSec * 1000);
    this.pollTimer = setTimeout(() => {
      void this.refreshAll().catch(() => {
        this.scheduleNext();
      });
    }, delayMs);
  }
}
