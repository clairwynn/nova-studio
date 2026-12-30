import type { ColabLedgerStore } from './ledger.js';
import type { ComputeOverview } from '@stelaxis/plugin-sdk';
import { AccountCooldownTracker } from './accountCooldown.js';
import { buildFreshComputeOverview } from './driverAccountOps.js';
import { formatHealthChecks } from './driverPool.js';
import { canReuseOverview } from './driverEnvironment.js';

export class DriverOverview {
  private cache: { ts: number; data: ComputeOverview } | null = null;
  private inflight: Promise<ComputeOverview> | null = null;
  private epoch = 0;

  constructor(
    private readonly deps: Omit<Parameters<typeof buildFreshComputeOverview>[0], 'forceRefresh'>,
    private readonly cooldowns: AccountCooldownTracker,
  ) {}

  clear() {
    this.cache = null;
    this.inflight = null;
    this.epoch += 1;
  }

  async checkHealth() {
    const environment = await this.deps.getEnvironment(true);
    return formatHealthChecks(environment, environment.cliOk ? await this.deps.getSlotStatus(true) : null);
  }

  async get(forceRefresh: boolean): Promise<ComputeOverview> {
    if (!forceRefresh && this.cache && canReuseOverview(this.cache)) return this.cache.data;
    if (!forceRefresh && this.inflight) return this.inflight;
    const epoch = this.epoch;
    const task = buildFreshComputeOverview({ ...this.deps, forceRefresh }).then((data) => {
      data.accounts = data.accounts.map((account) => {
        const lock = this.cooldowns.getCooldown(account.id);
        return { ...account, cooldownUntilMs: lock?.untilMs, authInvalid: lock?.kind === 'auth_invalid' };
      });
      if (this.inflight === task && epoch === this.epoch) this.cache = { ts: Date.now(), data };
      return data;
    }).finally(() => { if (this.inflight === task) this.inflight = null; });
    this.inflight = task;
    return task;
  }
}

export function createDriverCooldowns(ledger: ColabLedgerStore): AccountCooldownTracker {
  return new AccountCooldownTracker({
    read: () => ledger.getAccountCooldowns(),
    write: (entries) => ledger.saveAccountCooldowns(entries),
  });
}

export function knownEmptyOverview(
  providerId: string,
  accounts: { hasConfirmedNoSavedAccounts(): boolean },
  ledger: { hasConfirmedNoBillableRecords(): boolean },
  provisions: { listActiveTasks(): readonly unknown[] },
  tunnels: { list(): readonly unknown[] },
): ComputeOverview | null {
  if (!accounts.hasConfirmedNoSavedAccounts() || !ledger.hasConfirmedNoBillableRecords() ||
      provisions.listActiveTasks().length > 0 || tunnels.list().length > 0) return null;
  return { providerId, connected: false, canMutate: false, sessionsFresh: true, accounts: [], sessions: [], forwards: [] };
}
