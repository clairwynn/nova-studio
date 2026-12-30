import type { ComputeAccount, ComputeSession } from '@stelaxis/plugin-sdk';
import type { AccountStore } from './accountStore.js';
import type { ColabLedgerStore } from './ledger.js';
import { applyUsageResponse, readUsageWithRetry, usageAt } from './usageBalances.js';
import { SessionUsage } from './sessionUsage.js';
import { normalizeHardwareName, type AccountUsageSnapshot, type RemoteAssignment } from './usageMath.js';
export * from './usageMath.js';

const VANISH_GRACE_MS = 15_000;

interface UsageRefresh {
  accounts: ComputeAccount[];
  sessions: ComputeSession[];
  sessionsFresh: boolean;
}

export class UsageTracker {
  private readonly usageByAccount = new Map<string, AccountUsageSnapshot>();
  private readonly view: SessionUsage;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private inflightRefresh: Promise<UsageRefresh> | null = null;
  private disposed = false;

  constructor(
    private readonly accounts: AccountStore,
    private readonly ledger: ColabLedgerStore,
    providerId: string,
    private readonly onRefreshed: () => Promise<void> | void,
  ) {
    this.view = new SessionUsage(accounts, ledger, providerId, (id) => this.getAccountUsage(id));
  }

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
    this.view.assignmentsByAccount.delete(accountId);
    for (const k of Array.from(this.view.steadyMeasure.keys())) {
      if (k.startsWith(`${accountId}:`)) this.view.steadyMeasure.delete(k);
    }
  }

  removeEndpoint(accountId: string, endpoint: string): void {
    const list = this.view.assignmentsByAccount.get(accountId);
    if (list) {
      this.view.assignmentsByAccount.set(
        accountId,
        list.filter((a) => a.endpoint !== endpoint),
      );
    }
    this.view.cliSessionsByEndpoint.delete(endpoint);
  }

  reschedule(): void {
    if (!this.disposed) this.scheduleNext();
  }

  getAccountUsage(accountId: string): AccountUsageSnapshot | null {
    const snap = this.usageByAccount.get(accountId);
    return snap ? usageAt(snap, Date.now()) : null;
  }

  getAssignments(accountId: string): RemoteAssignment[] {
    return [...(this.view.assignmentsByAccount.get(accountId) ?? [])];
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
      applyUsageResponse(this.usageByAccount, this.accounts.listSaved().map((a) => a.id), undefined, Date.now());
      this.scheduleNext();
      return { ...this.buildAccountsAndSessions(), sessionsFresh: false };
    }
    if (!this.accounts.getActiveAccountId() && this.accounts.listSaved().length > 0) {
      await this.accounts.syncSlotStatus().catch(() => {});
    }
    const saved = this.accounts.listSaved();
    const activeAccountId = this.accounts.getActiveAccountId();
    if (saved.length === 0) {
      this.usageByAccount.clear();
      this.scheduleNext();
      // The provider certifies a known empty setup after checking local account and ledger state.
      return { accounts: [], sessions: [], sessionsFresh: false };
    }
    const ids = saved.map((a) => a.id);
    const queryStartMs = Date.now();
    const [usageRes, assignRes, cliSessRes] = await Promise.all([
      readUsageWithRetry(() => this.accounts.callHelper<unknown>('usage', ids, undefined, 20_000)),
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
      }>('assignments', ids, undefined, 30_000).catch(() => undefined),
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
    const live = this.accounts.listSaved();
    const identityStable = !this.disposed && !this.accounts.isOAuthInProgress()
      && this.accounts.getActiveAccountId() === activeAccountId && new Set(ids).size === ids.length
      && live.length === ids.length && saved.every((a) => live.some((b) => a.id === b.id && a.email === b.email));
    if (!identityStable) {
      this.usageByAccount.clear();
      this.scheduleNext();
      return { ...this.buildAccountsAndSessions(), sessionsFresh: false };
    }
    applyUsageResponse(this.usageByAccount, ids, usageRes, queryStartMs);
    this.view.cliSessionsByEndpoint.clear();
    if (cliSessRes.ok && Array.isArray(cliSessRes.data?.sessions)) {
      for (const s of cliSessRes.data.sessions) {
        if (typeof s?.endpoint === 'string' && typeof s.name === 'string' && s.endpoint && s.name) {
          const createdAt =
            (typeof s.created_at === 'string' ? s.created_at : undefined) ??
            (typeof s.created_epoch === 'number' && Number.isFinite(s.created_epoch) && Math.abs(s.created_epoch) <= 8.64e12
              ? new Date(s.created_epoch * 1000).toISOString()
              : undefined);
          this.view.cliSessionsByEndpoint.set(s.endpoint, {
            name: s.name,
            endpoint: s.endpoint,
            createdAt,
          });
        }
      }
    }

    const liveEndpoints = new Set<string>();
    const queriedOkAccounts = new Set<string>();
    const assignmentRows = assignRes?.ok === true && !assignRes.error && Array.isArray(assignRes.data?.accounts) ? assignRes.data.accounts : [];
    for (const accountId of ids) {
      const rows = assignmentRows.filter((item) => item?.id === accountId);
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
        proxyHost: typeof item.proxy_host === 'string' ? item.proxy_host : null,
      }));
      this.view.assignmentsByAccount.set(accountId, mapped);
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

    this.view.tickSpendAndRates(now);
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

  buildAccountsAndSessions(): { accounts: ComputeAccount[]; sessions: ComputeSession[] } {
    return this.view.buildAccountsAndSessions();
  }

  private scheduleNext(overrideMs?: number): void {
    if (this.disposed) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    const defs = this.ledger.getDefaults();
    const hasUnmanaged = Array.from(this.view.assignmentsByAccount.values()).some((list) => list.length > 0);
    const hasLive = this.ledger.listManaged().length > 0 || hasUnmanaged;
    const delayMs = overrideMs ?? (hasLive ? defs.usagePollActiveSec * 1000 : defs.usagePollIdleSec * 1000);
    this.pollTimer = setTimeout(() => {
      void this.refreshAll().catch(() => {
        this.scheduleNext();
      });
    }, delayMs);
  }
}
