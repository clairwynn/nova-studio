import { notifyProvisionObserver } from './provisionObserver.js';
import { probeAllocatedGpu } from './gpuAllocationProbe.js';
import type { ComputeSession, ProvisionEvent } from '@stelaxis/plugin-sdk';
import type { ColabExecRunner } from './execRunner.js';
import type { ColabDefaults, ColabLedgerStore, ManagedSessionRecord } from './ledger.js';
import {
  clearPendingAllocation, hasNativePendingStore, recordPendingAllocation,
  type PendingAllocationReason,
} from './pendingAllocStore.js';
import { HIGH_MEM_ALLOWED, isG4Tier, type ColabAcquireRequest } from './provisionerGuards.js';
import { isExplicitNonG4Hardware } from './allocErrorClassify.js';
import { extractRegionFromProxyHost, normalizeHardwareName, type RemoteAssignment } from './usageTracker.js';

export {
  IdempotencyTracker,
  type IdempotencyInflightLookup,
  type IdempotencyLookup,
} from './idempotencyTracker.js';

export interface PostAllocContext {
  providerId: string;
  pluginRootDir: string;
  execRunner: ColabExecRunner;
  ledger: ColabLedgerStore;
  onStopSession: (target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>, hardware: string) => Promise<void>;
  emit: (ev: ProvisionEvent) => void;
  signal: AbortSignal;
  req: ColabAcquireRequest;
  defaults: ColabDefaults;
  accountId: string;
  accountEmail: string;
  sessionName: string;
  assignment: RemoteAssignment;
  attempt: number;
  maxAttempts: number;
  minVramMib: number;
  onExhausted: 'stop_and_fail' | 'keep_last';
  /** Must be true only when endpoint ownership was explicitly verified (never inferred from a bare diff). */
  ownershipVerified?: boolean;
  probeRetryDelaysMs?: readonly number[];
}

export type PostAllocOutcome = { status: 'ready'; session: ComputeSession } | { status: 'retry_vram' };

const G4_KEEP_HINT = '已保留实例且未主动释放、重启或停卡，请点击「刷新」核对，勿重复开卡';

export async function finalizeAllocatedSession(ctx: PostAllocContext): Promise<PostAllocOutcome> {
  const { req, defaults, accountId, accountEmail, sessionName, assignment, signal } = ctx;
  const emit = (event: ProvisionEvent) => notifyProvisionObserver(() => ctx.emit(event));
  const idempotencyKey = req.idempotencyKey?.trim() || undefined;
  if (ctx.ownershipVerified !== true || !assignment.endpoint?.trim()) {
    const msg = '未能核实新分配实例的归属身份，已挂起且未释放或重开任何实例；请点击「刷新」核对远端会话列表';
    recordPendingAllocation(ctx.ledger, {
      accountId,
      idempotencyKey,
      sessionName,
      hardware: req.hardware,
      endpoint: null,
      reason: 'unverified_ownership',
      detail: msg,
    });
    emit({ stage: 'warning', message: msg });
    throw new Error(msg);
  }

  const isGpuTier = req.hardware !== 'CPU' && req.hardware !== 'V5E1' && req.hardware !== 'V6E1';
  let isG4 = isG4Tier(req.hardware, assignment.accelerator) || isG4Tier(assignment.variant);
  let nonG4Confirmed = isExplicitNonG4Hardware(assignment.accelerator, assignment.variant);
  let committedToLedger = false;
  let releasedEarly = false;
  let releaseAttempted = false;
  let g4WarningEmitted = false;
  let probingGpu = false;

  const persistG4Pending = (reason: PendingAllocationReason, detail: string, skipMockManagedWrite = false): void => {
    recordPendingAllocation(
      ctx.ledger,
      { accountId, idempotencyKey, sessionName, hardware: isG4 ? 'G4' : req.hardware, endpoint: assignment.endpoint, reason, detail },
      skipMockManagedWrite ? { skipMockManagedWrite: true } : undefined,
    );
  };
  const throwG4Preserved = (reasonText: string, pendingReason: PendingAllocationReason): never => {
    g4WarningEmitted = true;
    const msg = `G4 实例 ${assignment.endpoint} ${reasonText}；${G4_KEEP_HINT}`;
    persistG4Pending(pendingReason, msg);
    emit({ stage: 'warning', message: msg });
    throw new Error(msg);
  };
  const assertNotAborted = (): void => {
    if (!signal.aborted) return;
    if (isG4) throwG4Preserved('开卡已取消', 'g4_post_alloc_aborted');
    throw new Error('开卡已取消');
  };

  try {
    if (isG4) persistG4Pending('g4_probe_pending', 'G4 实例已连接，等待 GPU 探测完成', true);
    assertNotAborted();
    emit({ stage: 'allocated', message: '已分配云端 VM，正在探测 GPU 型号与显存...' });
    let gpuName: string | undefined;
    let vramMib: number | undefined;

    if (isGpuTier) {
      probingGpu = true;
      const probe = await probeAllocatedGpu({
        runner: ctx.execRunner, sessionName, accountId, signal,
        retry: !isG4 && nonG4Confirmed, retryDelaysMs: ctx.probeRetryDelaysMs,
      });
      probingGpu = false;
      gpuName = probe.gpuName;
      vramMib = probe.vramMib;
      if (isG4Tier(gpuName)) isG4 = true;
      if (isExplicitNonG4Hardware(undefined, gpuName)) nonG4Confirmed = true;
      assertNotAborted();
      if (isG4 && probe.error) throwG4Preserved('已连接但 GPU 探测失败（' + probe.error + '）', 'g4_probe_failed');
      if (probe.error) emit({ stage: 'warning', message: 'GPU 探测未完成：' + probe.error });

    }
    assertNotAborted();

    const byAssignment = normalizeHardwareName(assignment.accelerator, assignment.variant);
    const byProbe = gpuName ? normalizeHardwareName(gpuName) : '';
    const assignedTier = isG4Tier(byAssignment, byProbe) ? 'G4' : byProbe || byAssignment;
    if (assignedTier !== req.hardware || (req.hardware === 'G4' && !isG4Tier(byAssignment, byProbe))) {
      if (isG4) throwG4Preserved('云端实际档位与申请档位不符', 'g4_post_alloc_aborted');
      throw new Error('云端实际档位与申请档位不符，已中止设置');
    }

    emit({
      stage: 'probing',
      gpuName,
      vramMib,
      message: gpuName
        ? `实测 GPU：${gpuName}（${vramMib ? `${(vramMib / 1024).toFixed(1)} GB` : '?'}）`
        : `硬件就绪：${req.hardware}`,
    });

    const vramInsufficient =
      ctx.minVramMib > 0 && isGpuTier && (vramMib === undefined || vramMib < ctx.minVramMib);

    if (vramInsufficient) {
      const isLast = ctx.attempt >= ctx.maxAttempts;
      if (!isLast || ctx.onExhausted === 'stop_and_fail') {
        const reasonText =
          vramMib === undefined
            ? `无法探测显存大小（门槛 ${(ctx.minVramMib / 1024).toFixed(1)} GB）`
            : `实得显存 ${(vramMib / 1024).toFixed(1)} GB 低于门槛 ${(ctx.minVramMib / 1024).toFixed(1)} GB`;
        if (isG4) throwG4Preserved(`${reasonText}（按 G4 保护策略不自动释放或重开）`, 'g4_post_alloc_aborted');
        if (!nonG4Confirmed) throw new Error('云端硬件未核实，已保留实例等待对账');
        emit({ stage: 'warning', message: `${reasonText}，正在立即释放...` });
        releaseAttempted = true;
        await ctx.onStopSession({ name: sessionName, endpoint: assignment.endpoint, accountId }, req.hardware);
        releasedEarly = true;
        if (!isLast) return { status: 'retry_vram' };
        throw new Error(`连续 ${ctx.maxAttempts} 次未满足显存门槛 ${(ctx.minVramMib / 1024).toFixed(1)} GB，已全部释放`);
      }
      emit({ stage: 'warning', message: `显存未达门槛但策略为「保留末次」，已保留当前${isG4 ? ' G4 ' : ''}云卡` });
    }

    const maxRuntimeSec = isG4 ? null : req.maxRuntimeSec !== undefined ? req.maxRuntimeSec : defaults.maxRuntimeSec;
    const rawIdle = req.idleTimeoutSec !== undefined ? req.idleTimeoutSec : defaults.idleTimeoutSec;
    const idleTimeoutSec = isGpuTier && !isG4 ? rawIdle : null;
    const maxSpendCu = req.maxSpendCu !== undefined ? req.maxSpendCu : defaults.maxSpendCu;
    const minBalanceCu = req.minBalanceCu !== undefined ? req.minBalanceCu : defaults.minBalanceCu;
    const now = Date.now();
    const autoStopAtMs = maxRuntimeSec ? now + maxRuntimeSec * 1000 : null;

    let watchdogArmed = false;
    if (nonG4Confirmed && !isG4 && (autoStopAtMs !== null || idleTimeoutSec !== null)) {
      watchdogArmed = await ctx.execRunner.deployWatchdog(
        sessionName,
        accountId,
        ctx.pluginRootDir,
        { hardware: req.hardware, deadlineEpoch: autoStopAtMs ? autoStopAtMs / 1000 : null, idleTimeoutSec, graceSec: defaults.winddownGraceSec },
        signal,
      ).catch(() => false);
    }
    assertNotAborted();

    if (!isG4 && !nonG4Confirmed) throw new Error('云端硬件未核实，已保留实例等待对账');
    const region = extractRegionFromProxyHost(assignment.proxyHost);
    const managedRec: ManagedSessionRecord = {
      name: sessionName,
      accountId,
      endpoint: assignment.endpoint,
      hardware: isG4 ? 'G4' : req.hardware,
      gpuName: gpuName ?? (isG4 ? 'G4' : req.hardware),
      vramMib,
      region,
      highMem: Boolean(req.highMem && HIGH_MEM_ALLOWED.has(req.hardware)),
      startedAtMs: now,
      reused: false,
      policy: { maxRuntimeSec, idleTimeoutSec, maxSpendCu, minBalanceCu, winddownGraceSec: defaults.winddownGraceSec },
      autoStopAtMs,
      watchdogArmed,
      driveMounted: false,
      estimatedSpendCu: 0,
      lastSpendTickMs: now,
      guardWarnings: isG4 ? ['G4 不自动停卡，使用期间持续计费']
        : !watchdogArmed && (autoStopAtMs !== null || idleTimeoutSec !== null) ? ['云端看门狗状态未确认，本机停卡守卫仍生效'] : [],
      idempotencyKey,
    };
    const pendingQuery = { idempotencyKey, accountId, sessionName, endpoint: assignment.endpoint };
    ctx.ledger.upsertManaged(managedRec, pendingQuery);
    committedToLedger = true;
    if (!hasNativePendingStore(ctx.ledger)) {
      try { clearPendingAllocation(ctx.ledger, pendingQuery); }
      catch { emit({ stage: 'warning', message: '会话已登记，待核对记录暂未清除' }); }
    }

    emit({
      stage: 'ready',
      gpuName: managedRec.gpuName,
      vramMib,
      message: `云卡就绪：${sessionName}（${managedRec.gpuName}${watchdogArmed ? ' · VM 看门狗已武装' : ''}）`,
    });

    return {
      status: 'ready',
      session: {
        id: sessionName,
        name: sessionName,
        providerId: ctx.providerId,
        accountId,
        accountEmail,
        hardware: managedRec.hardware,
        gpuName: managedRec.gpuName,
        vramMib,
        region,
        highMem: managedRec.highMem,
        status: 'running',
        endpoint: assignment.endpoint,
        reused: false,
        startedAt: new Date(now).toISOString(),
        autoStopAt: autoStopAtMs,
        watchdogArmed,
      },
    };
  } catch (err) {
    if (!committedToLedger && !releasedEarly) {
      if (isG4) {
        if (!g4WarningEmitted) {
          const detail = err instanceof Error ? err.message : String(err);
          const pendingReason: PendingAllocationReason = probingGpu ? 'g4_probe_failed' : 'g4_post_alloc_aborted';
          const msg = `G4 实例 ${assignment.endpoint} 分配后处理未完成（${detail}）；${G4_KEEP_HINT}`;
          persistG4Pending(pendingReason, msg);
          emit({ stage: 'warning', message: msg });
          throw new Error(msg);
        }
      } else if (!nonG4Confirmed) {
        recordPendingAllocation(ctx.ledger, {
          accountId, idempotencyKey, sessionName, hardware: req.hardware, endpoint: assignment.endpoint,
          reason: 'unverified_ownership', detail: '云端硬件型号未核实，实例已保留',
        });
      } else {
        const retainUnconfirmedRelease = (stopError: unknown) => {
          const detail = stopError instanceof Error ? stopError.message : String(stopError);
          const message = '非 G4 实例 ' + assignment.endpoint + ' 的自动回收结果未核实（' + detail + '），已保留待核对记录';
          recordPendingAllocation(ctx.ledger, {
            accountId, idempotencyKey, sessionName, hardware: req.hardware, endpoint: assignment.endpoint,
            reason: 'unknown_outcome', detail: message,
          });
          emit({ stage: 'warning', message });
        };
        if (releaseAttempted) retainUnconfirmedRelease(err);
        else {
          try { await ctx.onStopSession({ name: sessionName, endpoint: assignment.endpoint, accountId }, req.hardware); }
          catch (stopError) { retainUnconfirmedRelease(stopError); }
        }
      }
    }
    throw err;
  }
}
