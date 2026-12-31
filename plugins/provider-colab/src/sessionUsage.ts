import type { ComputeAccount, ComputeSession } from '@stelaxis/plugin-sdk';
import type { AccountStore } from './accountStore.js';
import { hardwareRateKey, type ColabLedgerStore, type ManagedSessionRecord } from './ledger.js';
import {
  advanceManagedSpend, attributeSessionRates, extractRegionFromProxyHost, normalizeHardwareName,
  type RemoteAssignment, type CliSessionEntry, type AccountUsageSnapshot,
} from './usageMath.js';

const MEASURE_HOLD_MS = 120_000;

export class SessionUsage {
  readonly assignmentsByAccount = new Map<string, RemoteAssignment[]>();
  readonly cliSessionsByEndpoint = new Map<string, CliSessionEntry>();
  readonly steadyMeasure = new Map<string, { rate: number; sinceMs: number }>();

  constructor(
    private readonly accounts: AccountStore,
    private readonly ledger: ColabLedgerStore,
    private readonly providerId: string,
    private readonly getAccountUsage: (accountId: string) => AccountUsageSnapshot | null,
  ) {}

  /**
   * Mutates ledger spend accumulation & steady-state measured rates once per refresh tick
   * (never called during read-only view construction).
   */
  tickSpendAndRates(now: number): void {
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
        label: a.alias || a.email,
        email: a.email,
        active: a.id === activeId,
        balanceCu: snap?.balanceCu ?? null,
        burnRateCuPerHour: snap?.burnRateCuPerHour ?? null,
        etaHours: snap?.etaHours ?? null,
        assignmentsCount: snap?.assignmentsCount ?? 0,
        usageStale: snap?.stale ?? true,
        stale: snap?.stale ?? true,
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
        const cli = !m && acc.id === activeId ? this.cliSessionsByEndpoint.get(a.endpoint) : undefined;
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
        const liveTier = normalizeHardwareName(item.assignment.accelerator, item.assignment.variant);
        const changed = !!item.managed && liveTier !== item.managed.hardware;
        sessions.push({
          id: item.id,
          name: item.managed ? item.managed.name : item.cli ? item.cli.name : item.assignment.endpoint,
          providerId: this.providerId,
          accountId: acc.id,
          accountEmail: acc.email,
          hardware: changed ? liveTier : item.hardware,
          gpuName: changed ? liveTier : item.managed?.gpuName ?? item.hardware,
          vramMib: changed ? undefined : item.vramMib,
          ...(changed ? { releaseHold: 'pending' as const } : {}),
          region: item.managed?.region ?? extractRegionFromProxyHost(item.assignment.proxyHost),
          highMem: item.highMem,
          unmanaged: changed || item.unmanaged,
          reused: item.managed?.reused,
          driveMounted: item.managed?.driveMounted ?? false,
          status: 'running',
          endpoint: item.assignment.endpoint,
          startedAt: item.managed ? new Date(item.managed.startedAtMs).toISOString() : item.cli?.createdAt,
          estimatedRateCuPerHour: changed ? null : rate,
          estimatedRateSource: snap && !snap.stale && (snap.burnRateCuPerHour ?? 0) > 0 ? 'session' : 'reference',
          estimatedSpendCu: spendCu,
          autoStopAt: item.managed?.autoStopAtMs ?? null,
          watchdogArmed: item.managed?.watchdogArmed ?? false,
          guardWarnings: item.managed?.guardWarnings ?? [],
        });
      }
    }

    return { accounts, sessions };
  }
}
