import {
  computeSessionKey, rollbackStartup, sameComputeSession, VALID_GPU_TIERS,
  type ComputeProvider, type ComputeSession, type GpuTier, type PluginContext,
} from '@stelaxis/plugin-sdk';
import { isProtectedGpu, shouldAutoStopAfterFinish } from '../policy.js';
import { resolveGpuVramGb } from '../requestSchemas.js';
import type { RunDeliveryState } from '../delivery.js';

export const text = (v: unknown) => typeof v === 'string' ? v.trim() : '';
export const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

export function tier(v: unknown): GpuTier {
  const hw = VALID_GPU_TIERS.find(x => x === v);
  if (!hw || hw === 'V5E1' || hw === 'V6E1') throw new Error('训练器需要支持的 GPU 或 CPU');
  return hw;
}

export const sameSession = sameComputeSession;

export interface Target {
  provider: ComputeProvider;
  accountId: string;
  hardware: GpuTier;
  minVramMib?: number;
  availableVramGb: number;
  reuse?: ComputeSession;
  autoStop: boolean;
  balanceCu: number;
  minBalanceCu: number;
  rate: number | null;
}

export async function inspectTarget(ctx: PluginContext, payload: Record<string, unknown>, signal: AbortSignal,
  expected?: string, ownerId?: string): Promise<Target> {
  const provider = ctx.registry.getComputeProvider(text(payload.providerId) || undefined);
  if (!provider?.supportsAccountBoundAcquire || !provider.packAndUploadDir) throw new Error('算力插件缺少账号核对或数据集传输能力');
  const hardware = tier(payload.hardware);
  const view = await provider.getOverview({ bypassCache: true });
  signal.throwIfAborted();
  if (!view.connected || !view.canMutate || view.sessionsFresh !== true) throw new Error('请先刷新算力连接和会话列表');
  const active = view.accounts.find(a => a.active && a.id === view.activeAccountId);
  if (!active || [expected, text(payload.expectedAccountId), text(payload.accountId)].some(id => id && id !== active.id)) {
    throw new Error('当前账号与核准账号不一致');
  }
  if (active.stale || active.usageStale) throw new Error('账号余额已过期，请刷新后再启动');
  const balance = active.balanceCu;
  if (typeof balance !== 'number' || !Number.isFinite(balance)) throw new Error('当前账号余额未知');
  if (balance <= 0) throw new Error('当前账号没有可用算力额度');
  const minBalanceCu = typeof payload.minBalanceCu === 'number' ? payload.minBalanceCu : 0;
  if (!Number.isFinite(minBalanceCu) || minBalanceCu < 0 || balance <= minBalanceCu) throw new Error('账号可用余额未超过任务下限');
  const min = payload.minVramMib ?? 0;
  if (typeof min !== 'number' || ![0, 22528, 40960, 76800].includes(min)) throw new Error('最小显存选项无效');
  const chosen = text(payload.reuseSession);
  const matches = view.sessions.filter(s => s.id === chosen && s.accountId === active.id && s.providerId === provider.id);
  const reuse = chosen && matches.length === 1 ? matches[0] : undefined;
  if (chosen) {
    if (!reuse || reuse.status !== 'running' || !reuse.endpoint || !reuse.startedAt || reuse.hardware !== hardware || reuse.unmanaged) {
      throw new Error('复用会话已变更或无法确认身份，请重新选择显卡');
    }
    for (const lock of [reuse.lockOwner, ctx.runs.getSessionLockOwner?.(computeSessionKey(reuse))]) {
      if (lock && lock.ownerRunId !== ownerId) throw new Error('会话已被占用 · ' + lock.label);
    }
  }
  if (min && reuse && (!reuse.vramMib || reuse.vramMib < min)) throw new Error('当前会话不满足最小显存要求');
  const availableVramGb = reuse?.vramMib ? reuse.vramMib / 1024 : resolveGpuVramGb(hardware);
  const rate = reuse?.estimatedRateCuPerHour;
  return { provider, accountId: active.id, hardware, reuse, balanceCu: balance, minBalanceCu, minVramMib: min || undefined,
    availableVramGb, rate: typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 ? rate : null,
    autoStop: payload.autoStopOnFinish === true && !reuse && !isProtectedGpu(hardware) };
}

export async function allocate(ctx: PluginContext, id: string, target: Target, signal: AbortSignal, idempotencyKey = id) {
  const { provider, accountId, hardware, reuse } = target;
  const grab = ctx.runs.acquireGlobalGrabLock(id);
  if (!grab) throw new Error('其他任务正在申请算力');
  let session: ComputeSession | undefined;
  try {
    signal.throwIfAborted();
    session = await provider.acquire({ hardware, expectedAccountId: accountId, minVramMib: target.minVramMib, idempotencyKey,
      minBalanceCu: target.minBalanceCu, reuseSession: reuse?.name, autoRetry: false, maxAttempts: 1,
      onExhausted: 'keep_last', maxRuntimeSec: !reuse && !isProtectedGpu(hardware) && provider.completeStartup ? 7200 : null,
      idleTimeoutSec: null, maxSpendCu: null },
      event => { if (!signal.aborted) ctx.runs.updateRun(id, { metrics: { message: event.message } }); }, signal);
    signal.throwIfAborted();
    if (session.accountId !== accountId || session.hardware !== hardware || session.providerId !== provider.id ||
        session.status !== 'running' || session.unmanaged || !session.endpoint || !session.startedAt ||
        (reuse ? !sameSession(session, reuse) : session.reused !== false) || (target.minVramMib && (session.vramMib ?? 0) < target.minVramMib)) {
      throw new Error('实际分配的会话身份、显卡或容量与申请不一致');
    }
    const key = computeSessionKey(session);
    if (!ctx.runs.acquireSessionLock?.(key, id, ctx.runs.getRun(id)?.title || '训练')) {
      throw new Error('会话已被其他任务占用，未启动训练');
    }
    return { ...session, reused: !!reuse || session.reused !== false };
  } catch (error) {
    if (session) await rollbackStartup(ctx, { runId: id, provider, session, accountId, hardware, requestedReuse: !!reuse });
    throw error;
  } finally { await grab.dispose(); }
}

export async function finishSession(ctx: PluginContext, id: string, provider: ComputeProvider, session: ComputeSession,
  receipt: RunDeliveryState, signal: AbortSignal) {
  const run = ctx.runs.getRun(id);
  if (!run?.session || !sameSession(run.session, session) || run.status !== 'finishing' ||
      !shouldAutoStopAfterFinish({ autoStop: run.autoStop && run.config.autoStopOnFinish === true, reused: session.reused !== false,
        cancelledByUser: false, stopSessionOnCancel: false, hardware: session.hardware, gpuName: session.gpuName,
        deliveryVerified: receipt.deliveryVerified, archivedAllRequiredTargets: receipt.archivedAllRequiredTargets }) ||
      !provider.releaseConfirmedSession || !session.accountId || !session.endpoint || !session.startedAt ||
      isProtectedGpu(text(run.config.hardware)) || signal.aborted) return false;
  const view = await provider.getOverview({ bypassCache: true });
  const live = view.sessions.filter(s => sameSession(s, session));
  if (!view.connected || !view.canMutate || view.sessionsFresh !== true || view.activeAccountId !== session.accountId ||
      live.length !== 1 || live[0]!.status !== 'running' || live[0]!.reused || live[0]!.unmanaged ||
      isProtectedGpu(live[0]!.hardware, live[0]!.gpuName) || signal.aborted ||
      ctx.runs.getSessionLockOwner?.(computeSessionKey(session))?.ownerRunId !== id) return false;
  await provider.releaseConfirmedSession({
    session: { ...session, accountId: session.accountId, endpoint: session.endpoint, startedAt: session.startedAt },
    expectedActiveAccountId: session.accountId, deadlineMs: Date.now() + 30_000, signal,
  });
  return true;
}
