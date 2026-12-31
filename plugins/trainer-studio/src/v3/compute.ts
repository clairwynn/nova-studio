import {
  computeSessionKey, pendingForSession, rollbackStartup, sameComputeSession, VALID_GPU_TIERS,
  type ComputeOverview, type ComputeProvider, type ComputeSession, type GpuTier, type PluginContext, type RunRecord,
} from '@stelaxis/plugin-sdk';
import { isProtectedGpu, shouldAutoStopAfterFinish } from '../policy.js';
import { resolveGpuVramGb } from '../requestSchemas.js';
import { effectiveMinimum, meetsFallbackMinimum, primaryCapacityGb, providerMinimum } from '../fallbackLimits.js';
import type { RunDeliveryState } from '../delivery.js';
import { readRunDeliveryState } from '../deliveryState.js';
import { hourlyQuote, type RateSource } from './pricing.js';

export const text = (v: unknown) => typeof v === 'string' ? v.trim() : '';
export const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

export function tier(v: unknown): GpuTier {
  const hw = VALID_GPU_TIERS.find(x => x === v);
  if (!hw || hw === 'V5E1' || hw === 'V6E1') throw new Error('训练器需要支持的 GPU 或 CPU');
  return hw;
}

export const sameSession = sameComputeSession;

function pending(view: ComputeOverview, provider: ComputeProvider, session: ComputeSession) {
  return pendingForSession(view, session) ||
    pendingForSession({ ...view, pendingAllocations: provider.listPendingAllocations?.() }, session);
}

/** Only the same paused owner may explicitly retire its session after rechecking its local checkpoint. */
export function canReleasePaused(ctx: PluginContext, run: RunRecord, fresh: RunRecord,
  provider: ComputeProvider, view: ComputeOverview) {
  const session = run.session;
  if (!session?.endpoint || !session.accountId || !session.startedAt || session.providerId !== provider.id ||
      run.providerId !== provider.id || fresh.providerId !== provider.id || fresh.id !== run.id ||
      run.status !== 'paused' || fresh.status !== 'paused' || run.config.launchPending || fresh.config.launchPending ||
      run.config.reuseSession || fresh.config.reuseSession || fresh.config.launchAttempt !== run.config.launchAttempt ||
      run.remoteRunDir !== fresh.remoteRunDir || fresh.config.hardware !== session.hardware ||
      !fresh.session || !sameSession(fresh.session, session) || fresh.session.reused !== false ||
      session.reused !== false || !view.connected || !view.canMutate || view.sessionsFresh !== true ||
      view.activeAccountId !== session.accountId || pending(view, provider, session) ||
      ctx.runs.getSessionLockOwner?.(computeSessionKey(session))?.ownerRunId !== run.id) return false;
  const matches = view.sessions.filter(item => item.endpoint === session.endpoint);
  const live = matches[0];
  if (matches.length !== 1 || !live || !sameSession(live, session)) return false;
  return [session, fresh.session, live].every(s => s.status === 'running' && !s.reused && !s.unmanaged &&
    /^(T4|L4|A100|H100|CPU)$/.test(s.hardware) && !isProtectedGpu(s.hardware, s.gpuName) &&
    (!s.lockOwner || s.lockOwner.ownerRunId === run.id) &&
    [s.releaseHold, ctx.runs.getSessionReleaseHold?.(s)].every(hold => !hold || hold === 'paused' || hold === 'busy'));
}

export interface Target {
  provider: ComputeProvider;
  accountId: string;
  hardware: GpuTier;
  fallbackTiers?: GpuTier[];
  minVramMib?: number;
  inheritedMinVramMib?: number;
  availableVramGb: number;
  reuse?: ComputeSession;
  autoStop: boolean;
  balanceCu: number;
  minBalanceCu: number;
  rate: number | null;
  rateSource?: RateSource;
  estimatedCu?: number;
}

export function parseFallbacks(raw: unknown, hardware: GpuTier, minMib: number, hasReuse: boolean,
  limits?: ComputeProvider['fallbackVramMib']): GpuTier[] | undefined {
  if (hasReuse || isProtectedGpu(hardware) || !Array.isArray(raw) || !raw.length) return undefined;
  let prevGb = resolveGpuVramGb(hardware);
  const out: GpuTier[] = [];
  for (const item of raw) {
    const t = VALID_GPU_TIERS.find(x => x === item);
    const gb = t ? resolveGpuVramGb(t) : 0;
    if (!t || t === hardware || t === 'V5E1' || t === 'V6E1' || isProtectedGpu(t) || gb >= prevGb ||
        !meetsFallbackMinimum(t, gb, minMib, limits)) {
      throw new Error('备选档位必须按显存严格降序排列，且不得包含受保护或不满足显存下限的显卡');
    }
    prevGb = gb;
    out.push(t);
  }
  return out.length ? out : undefined;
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
    const currentLock = ctx.runs.getSessionLockOwner?.(computeSessionKey(reuse));
    for (const lock of [reuse.lockOwner, currentLock]) {
      if (lock && lock.ownerRunId !== ownerId) throw new Error('会话已被占用 · ' + lock.label);
    }
    const owner = ownerId ? ctx.runs.getRun(ownerId) : null;
    const ownPause = !!owner && owner.status === 'paused' && owner.pluginId === ctx.pluginId &&
      !owner.config.launchPending && !!owner.session && sameSession(owner.session, reuse) &&
      currentLock?.ownerRunId === owner.id;
    if (pending(view, provider, reuse) || view.sessions.filter(s => s.endpoint === reuse.endpoint).length !== 1 ||
        [reuse.releaseHold, ctx.runs.getSessionReleaseHold?.(reuse)].some(hold =>
          hold && hold !== 'reused' && !(ownPause && (hold === 'busy' || hold === 'paused')))) {
      throw new Error('会话仍在使用、待核实或尚未完成归档');
    }
  }
  if (min && reuse && (!reuse.vramMib || reuse.vramMib < min)) throw new Error('当前会话不满足最小显存要求');
  const providerDefault = provider.defaultMinVramMib;
  const bound = effectiveMinimum(hardware, min, Boolean(reuse), providerDefault);
  const fallbackTiers = parseFallbacks(payload.fallbackTiers, hardware, bound, Boolean(reuse), provider.fallbackVramMib);
  const nominal = resolveGpuVramGb(hardware);
  const availableVramGb = reuse ? (reuse.vramMib ? reuse.vramMib / 1024 : nominal)
    : primaryCapacityGb(hardware, nominal, bound, provider.largerTierVramMib);
  if (!reuse && bound > availableVramGb * 1024) throw new Error('最小显存超过所选档位容量');
  const quote = hourlyQuote(provider, view, hardware, reuse, !reuse && availableVramGb > nominal
    ? { minimum: bound, reference: availableVramGb * 1024 } : undefined);
  return { provider, accountId: active.id, hardware, ...(fallbackTiers ? { fallbackTiers } : {}), reuse, balanceCu: balance, minBalanceCu,
    minVramMib: bound || undefined, availableVramGb, ...quote,
    ...(!min && !reuse && hardware !== 'CPU' && providerDefault !== undefined ? { inheritedMinVramMib: bound } : {}),
    autoStop: payload.autoStopOnFinish === true && !reuse && !isProtectedGpu(hardware) };
}

export async function allocate(ctx: PluginContext, id: string, target: Target, signal: AbortSignal, idempotencyKey = id) {
  const { provider, accountId, hardware, reuse } = target;
  if (target.inheritedMinVramMib !== undefined && target.inheritedMinVramMib !== providerMinimum(provider.defaultMinVramMib)) {
    throw new Error('算力插件的最小显存设置已变化，请重新核对');
  }
  const fallbacks = !reuse && !isProtectedGpu(hardware) && target.fallbackTiers?.length ? target.fallbackTiers : undefined;
  const allowedHardware = new Set<string>([hardware, ...(fallbacks ?? [])]);
  const grab = ctx.runs.acquireGlobalGrabLock(id);
  if (!grab) throw new Error('其他任务正在申请算力');
  let session: ComputeSession | undefined;
  try {
    signal.throwIfAborted();
    session = await provider.acquire({ hardware, ...(fallbacks ? { fallbackTiers: fallbacks } : {}), expectedAccountId: accountId,
      minVramMib: target.minVramMib ?? target.inheritedMinVramMib, idempotencyKey, minBalanceCu: target.minBalanceCu, reuseSession: reuse?.name,
      ...(target.estimatedCu !== undefined ? { estimatedCu: target.estimatedCu } : {}),
      autoRetry: !!fallbacks, maxAttempts: fallbacks ? 1 + fallbacks.length : 1, onExhausted: 'keep_last',
      maxRuntimeSec: !reuse && !isProtectedGpu(hardware) && provider.completeStartup ? 7200 : null,
      idleTimeoutSec: null, maxSpendCu: null },
      event => { if (!signal.aborted) ctx.runs.updateRun(id, { metrics: { message: event.message } }); }, signal);
    signal.throwIfAborted();
    const hardwareMatch = allowedHardware.has(session.hardware) && (isProtectedGpu(hardware) || !isProtectedGpu(session.hardware, session.gpuName));
    if (session.accountId !== accountId || !hardwareMatch || session.providerId !== provider.id ||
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
    const rollbackHw = session && allowedHardware.has(session.hardware) && (isProtectedGpu(hardware) || !isProtectedGpu(session.hardware, session.gpuName))
      ? session.hardware : hardware;
    if (session) await rollbackStartup(ctx, { runId: id, provider, session, accountId, hardware: rollbackHw, requestedReuse: !!reuse });
    throw error;
  } finally { await grab.dispose(); }
}

function allTargetsArchived(state: RunDeliveryState | null): state is RunDeliveryState {
  return !!state && state.deliveryVerified === true && state.archivedAllRequiredTargets === true &&
    state.requiredTargets.includes('local') && state.failedTargets.length === 0 && !state.retryable &&
    state.requiredTargets.every(target => state.completedTargets.includes(target)) &&
    typeof state.manifestSha256 === 'string' && /^[0-9a-f]{64}$/.test(state.manifestSha256);
}

const finishing = new WeakMap<ComputeProvider, Set<string>>();

export async function finishSession(ctx: PluginContext, id: string, provider: ComputeProvider, session: ComputeSession,
  receipt: RunDeliveryState, signal: AbortSignal) {
  const run = ctx.runs.getRun(id);
  if (!run || !allTargetsArchived(receipt) || !provider.releaseConfirmedSession ||
      !session.accountId || !session.endpoint || !session.startedAt || session.providerId !== provider.id ||
      session.status !== 'running' || session.unmanaged || session.reused !== false ||
      isProtectedGpu(session.hardware,session.gpuName)) return false;
  const owner = () => {
    const current = ctx.runs.getRun(id);
    if (signal.aborted || !current?.session || current.status !== 'finishing' ||
        current.pluginId !== ctx.pluginId || current.id !== id || current.kind !== 'train' || current.legacyReadOnly ||
        current.providerId !== provider.id || current.engineId !== run.engineId ||
        !run.remoteRunDir || current.remoteRunDir !== run.remoteRunDir ||
        current.config.launchAttempt !== run.config.launchAttempt || current.config.launchPending !== false ||
        current.config.reuseSession || current.config.hardware !== session.hardware ||
        current.session.reused !== false || current.session.unmanaged || current.session.status !== 'running' ||
        !sameSession(current.session,session) || isProtectedGpu(current.session.hardware,current.session.gpuName) ||
        [session, current.session].some(s => (s.lockOwner && s.lockOwner.ownerRunId !== id) ||
          [s.releaseHold, ctx.runs.getSessionReleaseHold?.(s)].some(hold => hold && hold !== 'busy')) ||
        ctx.runs.getSessionLockOwner?.(computeSessionKey(session))?.ownerRunId !== id) return false;
    const saved = readRunDeliveryState(current);
    if (!allTargetsArchived(saved) || saved.manifestSha256 !== receipt.manifestSha256 ||
        saved.requiredTargets.length !== receipt.requiredTargets.length ||
        receipt.requiredTargets.some(target => !saved.requiredTargets.includes(target))) return false;
    return shouldAutoStopAfterFinish({ autoStop: current.autoStop && current.config.autoStopOnFinish === true,
      reused: session.reused !== false, cancelledByUser: false, stopSessionOnCancel: false,
      hardware: session.hardware, gpuName: session.gpuName, deliveryVerified: saved.deliveryVerified,
      archivedAllRequiredTargets: saved.archivedAllRequiredTargets });
  };
  if (!owner()) return false;
  const view = await provider.getOverview({ bypassCache: true });
  const live = view.sessions.filter(s => s.endpoint === session.endpoint);
  const found = live[0];
  const hasPending = pending(view, provider, session);
  if (!view.connected || !view.canMutate || view.sessionsFresh !== true || view.activeAccountId !== session.accountId ||
      hasPending ||
      live.length !== 1 || !found || !sameSession(found,session) || found.status !== 'running' ||
      found.reused || found.unmanaged || (found.releaseHold && found.releaseHold !== 'busy') ||
      (found.lockOwner && found.lockOwner.ownerRunId !== id) ||
      isProtectedGpu(found.hardware, found.gpuName) || !owner()) return false;
  const releasing = finishing.get(provider) ?? new Set<string>();
  const key = computeSessionKey(session);
  if (releasing.has(key)) return false;
  finishing.set(provider, releasing);
  releasing.add(key);
  try {
    await provider.releaseConfirmedSession({
      session: { ...session, accountId: session.accountId, endpoint: session.endpoint, startedAt: session.startedAt },
      expectedActiveAccountId: session.accountId, deadlineMs: Date.now() + 30_000, signal,
    });
    return true;
  } finally { releasing.delete(key); }
}
