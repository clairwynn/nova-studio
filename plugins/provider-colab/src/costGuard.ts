import { computeSessionKey, sameComputeSession, type ComputeConfirmedRelease, type ComputeSession } from '@stelaxis/plugin-sdk';
import type { DeadlineClaim } from './sessionOwnership.js';
import type { ColabExecRunner } from './execRunner.js';
import type { AccountStore } from './accountStore.js';
import type { ColabLedgerStore, ManagedSessionRecord } from './ledger.js';
import type { AccountUsageSnapshot } from './usageTracker.js';
import { evaluateSessionCostGuard, computeNextAutoStopDeadline } from './costEvaluation.js';
import { currentIdentity, withSessionChange } from './sessionChanges.js';
import { protectsSession } from './sessionProtection.js';
import {
  stopConfirmed, stopFreshAllocation, stopManaged, stopManually, type StopReason, type StopTarget,
} from './sessionStop.js';
export * from './costEvaluation.js';
export { ComputeSessionChangedError } from './sessionChanges.js';

export interface CostGuardDeps {
  providerId?: string;
  pluginRootDir: string;
  getDistro: () => string;
  getColabPath: () => string;
  getPythonPath: () => string;
  getProxyUrl?: () => string;
  accounts: AccountStore;
  ledger: ColabLedgerStore;
  execRunner: ColabExecRunner;
  getAccountUsage: (accountId: string) => AccountUsageSnapshot | null;
  closeTunnelsForSession: (sessionName: string, accountId: string) => Promise<void>;
  onEndpointStopped?: (accountId: string, endpoint: string) => void;
  onNotify: (level: 'info' | 'warning' | 'error', title: string, body: string) => void;
  getSessionReleaseHold?: (session: ComputeSession) => ComputeSession['releaseHold'];
  getSessionLockOwner?: (sessionKey: string) => { ownerRunId: string; label: string } | null;
}

export class ColabCostGuard {
  private readonly stoppingEndpoints = new Set<string>();

  constructor(private readonly deps: CostGuardDeps) {}

  private isHeldByHost(rec: ManagedSessionRecord, claim?: DeadlineClaim): boolean {
    const providerId = this.deps.providerId || 'stelaxis.provider-colab';
    const session: ComputeSession = {
      id: rec.name, name: rec.name, providerId, accountId: rec.accountId, endpoint: rec.endpoint,
      hardware: rec.hardware, gpuName: rec.gpuName, status: 'running',
      startedAt: new Date(rec.startedAtMs).toISOString(), reused: rec.reused,
    };
    const owner = this.deps.getSessionLockOwner?.(computeSessionKey(session));
    const hold = this.deps.getSessionReleaseHold?.(session);
    if (!claim) return Boolean(hold || owner);
    // Only the route's own short-lived lock may be ignored, for the precise target it claimed.
    return owner?.ownerRunId !== claim.ownerRunId || !sameComputeSession(session, claim.session) ||
      (hold !== undefined && hold !== 'busy') || this.deps.ledger.listPendingAllocations().some(
        item => item.endpoint === rec.endpoint || (item.accountId === rec.accountId && item.sessionName === rec.name));
  }

  async runGuardRound(): Promise<void> {
    const now = Date.now();
    const stops: Promise<void>[] = [];
    for (const rec of this.deps.ledger.listManaged()) {
      const usage = this.deps.getAccountUsage(rec.accountId);
      const evalRes = evaluateSessionCostGuard({ session: rec, usage, nowMs: now });
      const held = evalRes.shouldStop && this.isHeldByHost(rec);
      const warnings = held
        ? [...new Set([...evalRes.warnings, '会话正被运行中、暂停、待核对或未归档任务占用，计费守卫暂不自动停卡'])]
        : evalRes.warnings;
      this.deps.ledger.patchManaged(rec.endpoint, { guardWarnings: warnings }, rec.accountId);

      if (evalRes.shouldStop && !held) {
        const stopKey = `${rec.accountId}:${rec.endpoint}`;
        if (this.stoppingEndpoints.has(stopKey)) continue;
        this.stoppingEndpoints.add(stopKey);
        this.deps.onNotify('warning', `计费守卫触发停卡：${rec.name}`, evalRes.stopReason || '已达到预设安全上限');
        stops.push(
          this.stopSession({ name: rec.name, endpoint: rec.endpoint, accountId: rec.accountId }, 'cost_guard')
            .catch((err) => {
              const msg = err instanceof Error ? err.message : String(err);
              this.deps.ledger.patchManaged(rec.endpoint, { guardStopError: msg }, rec.accountId);
              this.deps.onNotify('error', `计费守卫停卡失败：${rec.name}`, `云卡可能仍在计费，请手动停卡：${msg}`);
            })
            .finally(() => {
              this.stoppingEndpoints.delete(stopKey);
            }),
        );
      }
    }
    if (stops.length > 0) await Promise.allSettled(stops);
  }

  async extendSession(
    nameOrEp: string,
    accountId?: string,
    bySec?: number,
    mode: 'additive' | 'sliding' = 'additive',
    claim?: DeadlineClaim,
  ): Promise<{ ok: boolean; autoStopAtMs: number | null; message?: string }> {
    const rec = this.deps.ledger.getManaged(nameOrEp, accountId);
    if (!rec) return { ok: false, autoStopAtMs: null, message: '仅已纳管会话支持自动停卡续期' };
    if (protectsSession(rec)) {
      return { ok: mode === 'sliding', autoStopAtMs: null, message: '受保护会话不启用自动停卡' };
    }
    if (mode === 'additive' && this.isHeldByHost(rec, claim)) {
      return { ok: false, autoStopAtMs: rec.autoStopAtMs, message: '会话正被任务占用、待核对或尚未归档，不可变更自动停卡' };
    }
    return withSessionChange(this.deps.ledger, rec.endpoint, () => this.extendLocked(rec, bySec, mode));
  }

  private async extendLocked(rec: ManagedSessionRecord, bySec: number | undefined, mode: 'additive' | 'sliding') {
    currentIdentity(this.deps.ledger, rec);
    // Sliding keepalive must NEVER silently re-arm an explicitly unlimited session
    if (mode === 'sliding' && rec.autoStopAtMs === null) {
      return { ok: true, autoStopAtMs: null };
    }

    const defaultSec = this.deps.ledger.getDefaults().maxRuntimeSec ?? 7200;
    let durationSec = defaultSec;
    if (bySec !== undefined) {
      if (typeof bySec !== 'number' || !Number.isFinite(bySec) || bySec <= 0) {
        throw new Error('续期时长必须是大于 0 的有效秒数');
      }
      durationSec = bySec;
    }

    const nextAutoStopAtMs = computeNextAutoStopDeadline({
      nowMs: Date.now(),
      currentAutoStopAtMs: rec.autoStopAtMs,
      durationSec,
      mode,
    });

    // In sliding keepalive mode, skip unnecessary remote exec if deadline didn't actually move by >= 5 min
    if (mode === 'sliding' && rec.autoStopAtMs !== null && rec.watchdogArmed && nextAutoStopAtMs - rec.autoStopAtMs < 300_000) {
      return { ok: true, autoStopAtMs: rec.autoStopAtMs };
    }

    let armed = rec.watchdogArmed;
    const wasArmed = rec.watchdogArmed;
    if (armed) {
      armed = await this.deps.execRunner.updateWatchdogConfig(rec.name, rec.accountId, {
        deadline_epoch: nextAutoStopAtMs / 1000,
        cancelled: false,
      });
    }
    if (!armed) {
      armed = await this.deps.execRunner.deployWatchdog(rec.name, rec.accountId, this.deps.pluginRootDir, {
        hardware: rec.hardware,
        deadlineEpoch: nextAutoStopAtMs / 1000,
        idleTimeoutSec: rec.policy.idleTimeoutSec,
        graceSec: rec.policy.winddownGraceSec,
      });
    }
    if (wasArmed && !armed) {
      throw new Error('无法更新云端 VM 看门狗配置，原定时停卡可能仍在生效，请检查连接后重试');
    }
    try {
      currentIdentity(this.deps.ledger, rec);
      this.deps.ledger.patchManaged(rec.endpoint, { autoStopAtMs: nextAutoStopAtMs, watchdogArmed: armed }, rec.accountId);
    } catch (err) {
      if (!wasArmed && armed) {
        await this.deps.execRunner.updateWatchdogConfig(rec.name, rec.accountId, {
          deadline_epoch: null, idle_timeout_s: null, cancelled: true,
        }).catch(() => {});
      }
      throw err;
    }
    return { ok: true, autoStopAtMs: nextAutoStopAtMs, watchdogArmed: armed };
  }

  async setAutoStop(
    nameOrEp: string,
    accountId: string | undefined,
    inSec: number,
    claim?: DeadlineClaim,
  ): Promise<{ ok: boolean; autoStopAtMs: number; watchdogArmed: boolean }> {
    if (typeof inSec !== 'number' || !Number.isFinite(inSec) || inSec <= 0) {
      throw new Error('自动停卡倒计时必须是大于 0 的有效秒数');
    }
    const rec = this.deps.ledger.getManaged(nameOrEp, accountId);
    if (!rec) throw new Error('找不到对应的已纳管会话');
    if (protectsSession(rec)) throw new Error('受保护会话不启用自动停卡');
    if (this.isHeldByHost(rec, claim)) throw new Error('会话正被任务占用、待核对或尚未归档，不可设置自动停卡');
    return withSessionChange(this.deps.ledger, rec.endpoint, () => this.setLocked(rec, inSec));
  }

  private async setLocked(rec: ManagedSessionRecord, inSec: number) {
    currentIdentity(this.deps.ledger, rec);
    const safeSec = Math.max(300, Math.min(86_400, Math.round(inSec)));
    const nextAutoStopAtMs = Date.now() + safeSec * 1000;
    const armed = await this.deps.execRunner.deployWatchdog(rec.name, rec.accountId, this.deps.pluginRootDir, {
      hardware: rec.hardware,
      deadlineEpoch: nextAutoStopAtMs / 1000,
      idleTimeoutSec: rec.policy.idleTimeoutSec,
      graceSec: rec.policy.winddownGraceSec,
    });
    try {
      currentIdentity(this.deps.ledger, rec);
      this.deps.ledger.patchManaged(
        rec.endpoint,
        { autoStopAtMs: nextAutoStopAtMs, watchdogArmed: armed, policy: { ...rec.policy, maxRuntimeSec: safeSec } },
        rec.accountId,
      );
    } catch (err) {
      if (!rec.watchdogArmed && armed) {
        await this.deps.execRunner.updateWatchdogConfig(rec.name, rec.accountId, {
          deadline_epoch: null, idle_timeout_s: null, cancelled: true,
        }).catch(() => {});
      }
      throw err;
    }
    return { ok: true, autoStopAtMs: nextAutoStopAtMs, watchdogArmed: armed };
  }

  async completeStartup(session: ComputeSession, key: string) {
    const rec = session.endpoint && this.deps.ledger.getManaged(session.endpoint, session.accountId);
    if (!rec || !key || rec.idempotencyKey !== key || rec.accountId !== session.accountId ||
        rec.endpoint !== session.endpoint || rec.name !== session.name || rec.reused || session.reused !== false ||
        rec.hardware !== session.hardware || rec.autoStopAtMs !== session.autoStopAt ||
        new Date(rec.startedAtMs).toISOString() !== session.startedAt) {
      throw new Error('启动保护期限或会话身份已变化，保留原策略');
    }
    await withSessionChange(this.deps.ledger, rec.endpoint, () => this.cancelLocked(rec));
  }

  async cancelAutoStop(nameOrEp: string, accountId?: string): Promise<{ ok: boolean }> {
    const rec = this.deps.ledger.getManaged(nameOrEp, accountId);
    if (!rec) throw new Error('找不到对应的已纳管会话');
    return withSessionChange(this.deps.ledger, rec.endpoint, () => this.cancelLocked(rec));
  }

  private async cancelLocked(rec: ManagedSessionRecord) {
    currentIdentity(this.deps.ledger, rec);
    const keepIdleWatchdog = !protectsSession(rec) && rec.policy.idleTimeoutSec !== null && rec.policy.idleTimeoutSec > 0;
    // A lost install receipt does not prove that the VM has no timer. Persist the
    // cancellation remotely and confirm it before clearing the startup deadline.
    if (rec.watchdogArmed || rec.autoStopAtMs !== null || rec.policy.idleTimeoutSec !== null) {
      const updated = await this.deps.execRunner.updateWatchdogConfig(
        rec.name,
        rec.accountId,
        keepIdleWatchdog ? { deadline_epoch: null, cancelled: false } : { deadline_epoch: null, idle_timeout_s: null, cancelled: true },
      );
      if (!updated) {
        throw new Error('无法更新云端 VM 看门狗配置，原定时停卡可能仍在生效，请检查连接后重试');
      }
    }
    currentIdentity(this.deps.ledger, rec);
    this.deps.ledger.patchManaged(
      rec.endpoint,
      {
        autoStopAtMs: null,
        watchdogArmed: keepIdleWatchdog ? rec.watchdogArmed : false,
        policy: { ...rec.policy, maxRuntimeSec: null, idleTimeoutSec: keepIdleWatchdog ? rec.policy.idleTimeoutSec : null },
      },
      rec.accountId,
    );
    return { ok: true };
  }

  stopConfirmedSession(request: ComputeConfirmedRelease) {
    return stopConfirmed(this.deps, request);
  }

  stopFreshAllocation(target: StopTarget, hardware: string) {
    return stopFreshAllocation(this.deps, target, hardware);
  }

  stopSession(target: StopTarget, reason: StopReason = 'user') {
    return reason === 'user' ? stopManually(this.deps, target) : stopManaged(this.deps, target, reason);
  }
}
