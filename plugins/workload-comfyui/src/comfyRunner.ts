import crypto from 'node:crypto';
import path from 'node:path';
import type { AcquireGpuRequest, ComputeProvider, ComputeSession, PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import {
  ACTIVE_DEPLOY_STATUSES, clearedRunMetrics, evaluateConfirmDriveTarget, evaluateRestartTarget,
  evaluateStopTarget, executeRestartService, executeStopRun, getRunLocalPort, handleDeployFailure,
  listPluginComfyRuns, toDriveOutDir, type ComfyControl, type RunnerOwnershipState,
} from './comfyLifecycleOps.js';
import { ComfyLaunchRequestSchema, type ComfyLaunchRequest, type ComfyPresetStore } from './comfyPresets.js';
import { createManualAssetGuard, ensureLinksActive, prepareComfyLinks, refreshFavoriteSelection, uploadDeliveredLora, type PreparedComfyLinks } from './comfySelections.js';
import {
  findBlockingPendingAllocation, findReusableOverviewSession, readProviderPendingAllocations,
} from './comfyProviderInspect.js';
import {
  buildInstallScript, buildStartComfyScript, defaultProbeComfyLocal, ensureCloudModelAssets,
  mountDriveInteractive, sleepAbortable, syncAssetsToSession, uploadComfySecrets, verifyAndReattachSession,
} from './comfyScripts.js';
import { validateGitRef } from './helpers.js';
import { checkPortAvailability, DEFAULT_COMFY_PORT, type PortOccupiedChecker } from './portProbe.js';

export interface ComfyRunnerDeps {
  isPortOccupied?: PortOccupiedChecker; probeLocal?: (localPort: number) => Promise<boolean>; probeAttempts?: number; probeDelayMs?: number;
}
type AcquireReqWithIdem = AcquireGpuRequest & { idempotencyKey?: string };
interface ActiveRestartOp { epoch: number; runId: string; abort: AbortController; }

const STOPPING_409 = { status: 409, body: { ok: false, error: '当前正在停止 ComfyUI，请稍后重试' } };
const STALE_START_409 = { status: 409, body: { ok: false, stale: true, error: '启动操作已被停止取代，请重试' } };

export function createComfyRunner(ctx: PluginContext, presetStore: ComfyPresetStore, deps: ComfyRunnerDeps = {}) {
  let activeCtrl: ComfyControl | null = null;
  let opEpoch = 0; let startingSyncLock = false; let stoppingSyncLock = false;
  let activeRestart: ActiveRestartOp | null = null;
  const probeLocal = deps.probeLocal ?? defaultProbeComfyLocal;
  const probeAttempts = Math.max(1, deps.probeAttempts ?? 8);
  const probeDelayMs = Math.max(0, deps.probeDelayMs ?? 400);

  const clearActive = () => { if (activeCtrl?.extendTimer) clearInterval(activeCtrl.extendTimer); activeCtrl = null; };
  const abortPendingRestart = () => { if (!activeRestart) return; const prev = activeRestart; activeRestart = null; prev.abort.abort(); };
  const getOwnershipState = (): RunnerOwnershipState => ({
    activeCtrlRunId: activeCtrl?.runId ?? null, activeRestartRunId: activeRestart?.runId ?? null, startingSyncLock, stoppingSyncLock,
  });
  const canRollbackForward = (runId: string, localPort: number): boolean => !activeRestart && !startingSyncLock && !activeCtrl
    && !listPluginComfyRuns(ctx, 20).some((r) => r.id !== runId && (r.status === 'running' || ACTIVE_DEPLOY_STATUSES.has(r.status)) && getRunLocalPort(r) === localPort);
  const getOutputRoot = (): string => { const c = ctx.settings.getCore<string>('outputDir', '').trim(); return c ? path.resolve(c) : path.join(ctx.appDataRoot, 'output'); };
  const getLocalLorasDir = (): string => ctx.settings.get<string>('comfyLocalLorasDir', '').trim();
  const getWorkflowsDir = (): string => ctx.settings.get<string>('comfyWorkflowsDir', '').trim();
  const waitForLocalStats = async (localPort: number, signal?: AbortSignal): Promise<boolean> => {
    for (let i = 0; i < probeAttempts; i++) {
      if (signal?.aborted) return false;
      if (await probeLocal(localPort)) return true;
      if (i + 1 < probeAttempts) { try { await sleepAbortable(probeDelayMs, signal); } catch { return false; } }
    }
    return false;
  };
  const startWatchdog = (runId: string, provider: ComputeProvider, session: ComputeSession, epoch: number) => {
    if (epoch !== opEpoch || !activeCtrl || activeCtrl.runId !== runId || activeCtrl.epoch !== epoch) return;
    if (activeCtrl.extendTimer) clearInterval(activeCtrl.extendTimer);
    const timer = setInterval(() => {
      if (epoch !== opEpoch || !activeCtrl || activeCtrl.runId !== runId || activeCtrl.epoch !== epoch) { clearInterval(timer); return; }
      provider.extend(session).then((r) => {
        if (epoch === opEpoch && r.ok) ctx.runs.appendLog(runId, 'info', '[*] 15m 看门狗自动续期 ComfyUI 会话成功');
      }).catch(() => {});
    }, 15 * 60 * 1000);
    activeCtrl.extendTimer = timer;
  };
  const armRunningWatchdog = (runId: string, provider: ComputeProvider, session: ComputeSession, epoch: number) => {
    if (epoch !== opEpoch) return;
    if (!activeCtrl || activeCtrl.runId !== runId || activeCtrl.epoch !== epoch) { clearActive(); activeCtrl = { runId, epoch, abort: new AbortController(), deploying: false }; }
    startWatchdog(runId, provider, session, epoch);
  };
  const syncAssets = (opts: {
    runId: string; provider: ComputeProvider; session: ComputeSession;
    syncWorkflows?: boolean | string[]; syncLoras: string[]; strictMissing?: boolean; signal?: AbortSignal;
  }) => syncAssetsToSession(ctx, {
    ...opts, workflowsDir: getWorkflowsDir(), outputDir: getOutputRoot(), localLorasDir: getLocalLorasDir() || undefined,
  });

  const start = async (rawBody: unknown, signal?: AbortSignal) => {
    const parsedRes = ComfyLaunchRequestSchema.safeParse(rawBody ?? {});
    if (!parsedRes.success) return { status: 400, body: { ok: false, error: parsedRes.error.message } };
    const req: ComfyLaunchRequest = parsedRes.data;
    const provider = ctx.registry.getComputeProvider(req.providerId);
    if (!provider) return { status: 400, body: { ok: false, error: '未启用任何算力插件，请先在插件中心启用云端算力插件' } };
    const manualLoras = [...new Set([...(req.syncLocalLoras ?? []), ...(req.syncLoras ?? [])])];
    const verifyManualAssets = createManualAssetGuard(ctx, manualLoras, Boolean(req.cloudModelAssets?.length),
      () => ({ outputDir: getOutputRoot(), localLorasDir: getLocalLorasDir() || undefined }));
    const preset = presetStore.get(req.presetId);
    if (!preset) return { status: 400, body: { ok: false, error: `找不到 ComfyUI 环境预设：${req.presetId}` } };

    let comfyRef: string;
    try { comfyRef = validateGitRef(preset.comfyRef || ctx.settings.get<string>('comfyPinnedRef', 'master') || 'master'); } catch (err) {
      return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
    }
    if (stoppingSyncLock) return STOPPING_409;
    const recentRuns = listPluginComfyRuns(ctx, 20);
    if (startingSyncLock || activeRestart !== null || activeCtrl?.deploying || recentRuns.some((r) => ACTIVE_DEPLOY_STATUSES.has(r.status))) {
      return { status: 409, body: { ok: false, error: '已有 ComfyUI 正在部署中，请等待完成或先点击停止' } };
    }
    startingSyncLock = true;
    const epochAtEntry = opEpoch; let startEpoch = 0;
    let run: RunRecord; let ctrl: ComfyControl; let links: PreparedComfyLinks = {}; let handedOff = false;
    let grabLock: { dispose(): void | Promise<void> } | null = null;
    const runId = `comfy-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    const effectiveIdempotencyKey = req.idempotencyKey ?? runId;
    let ovBefore: Awaited<ReturnType<ComputeProvider['getOverview']>> | null = null;
    try {
      verifyManualAssets();
      links = await prepareComfyLinks(ctx, getOutputRoot(), req, signal);
      ovBefore = await provider.getOverview().catch(() => null);
      if (epochAtEntry !== opEpoch || stoppingSyncLock) return STALE_START_409;
      const managedPorts = new Set<number>((ovBefore?.forwards ?? []).filter((f) => f.remotePort === 8188).map((f) => f.localPort));
      const portInfo = await checkPortAvailability(req.localPort, { isPortOccupied: deps.isPortOccupied, managedPorts });
      if (epochAtEntry !== opEpoch || stoppingSyncLock) return STALE_START_409;
      if (!portInfo.available) return { status: 409, body: { ok: false, error: portInfo.error || `本机端口 :${req.localPort} 已被占用`, suggestedPort: portInfo.suggestedPort } };
      if (links.favorite) links.favorite = await refreshFavoriteSelection(ctx, links.favorite);
      if (epochAtEntry !== opEpoch || stoppingSyncLock) return STALE_START_409;
      verifyManualAssets(); ensureLinksActive(ctx, links);
      if (req.reuseSession && req.requireVisibleSession && !findReusableOverviewSession(ovBefore, req.reuseSession, [])) {
        throw new Error('已选复用会话不可用，请返回并重新选择');
      }
      if (signal?.aborted) return STALE_START_409;
      grabLock = ctx.runs.acquireGlobalGrabLock(runId);
      if (!grabLock) return { status: 409, body: { ok: false, error: '当前有另一项抢卡任务正在进行，请稍候' } };
      if (epochAtEntry !== opEpoch || stoppingSyncLock) { grabLock.dispose(); return STALE_START_409; }
      startEpoch = ++opEpoch;
      const runningRuns = listPluginComfyRuns(ctx, 20).filter((r) => r.status === 'running');
      for (const prev of runningRuns) {
        if (startEpoch !== opEpoch || stoppingSyncLock) { grabLock.dispose(); return STALE_START_409; }
        const curPrev = ctx.runs.getRun(prev.id);
        if (!curPrev || curPrev.status !== 'running') continue;
        if (curPrev.session) {
          const prevProvider = ctx.registry.getComputeProvider(curPrev.providerId) ?? provider;
          await prevProvider.closePortForward(curPrev.metrics.localPort || DEFAULT_COMFY_PORT).catch(() => {});
        }
        if (startEpoch !== opEpoch || stoppingSyncLock) { grabLock.dispose(); return STALE_START_409; }
        if (ctx.runs.getRun(prev.id)?.status === 'running') {
          ctx.runs.updateRun(prev.id, { status: 'stopped', metrics: clearedRunMetrics('已切换至新的 ComfyUI 会话（原云卡已保留）') });
        }
      }
      if (startEpoch !== opEpoch || stoppingSyncLock) { grabLock.dispose(); return STALE_START_409; }
      if (runningRuns.length > 0) clearActive();
      verifyManualAssets(); ensureLinksActive(ctx, links);
      const storageProviderId = links.favorite?.provider.id ?? (req.cloudModelAssets?.length ? ctx.registry.getStorageProvider()?.id : undefined);
      run = ctx.runs.createRun({
        id: runId, pluginId: ctx.pluginId, kind: 'comfyui', title: `ComfyUI (${req.hardware} · :${req.localPort})`,
        status: 'grabbing', providerId: provider.id, session: null,
        config: { ...req, providerId: req.providerId ?? provider.id, idempotencyKey: effectiveIdempotencyKey,
          ...(storageProviderId ? { __stelaxisStorageProviderId: storageProviderId } : {}) },
        metrics: { localPort: req.localPort, message: '正在申请云端 GPU...' }, autoStop: false,
      });
      clearActive(); ctrl = { runId, epoch: startEpoch, abort: new AbortController(), deploying: true }; activeCtrl = ctrl; handedOff = true;
    } catch (err) {
      grabLock?.dispose();
      return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
    } finally { if (!handedOff) links.delivery?.dispose(); startingSyncLock = false; }

    const effectiveNodes = req.customNodes ?? preset.customNodes;
    const mergedLoras = manualLoras.filter((item) => item !== links.delivery?.relPath);
    const heldLock = grabLock;
    void (async () => {
      let session: ComputeSession | null = null;
      let forwardOpened = false; let secretsUploaded = false; let comfyStarted = false;
      const isDeployStale = () => Boolean(ctrl.stopped || ctrl.abort.signal.aborted || ctrl.epoch !== opEpoch);
      const checkAborted = () => { if (isDeployStale()) throw new Error('已取消'); };
      try {
        checkAborted();
        const pendingBefore = await readProviderPendingAllocations(provider, ovBefore);
        if (links.favorite) links.favorite = await refreshFavoriteSelection(ctx, links.favorite);
        checkAborted(); verifyManualAssets(); ensureLinksActive(ctx, links);
        const directReuse = findReusableOverviewSession(ovBefore, req.reuseSession, pendingBefore);
        if (directReuse) {
          session = directReuse;
          ctx.runs.appendLog(runId, 'info', `[抢卡] 直接复用现有云端会话 ${session.name}（${session.gpuName || session.hardware}）`);
          ctx.runs.updateRun(runId, { metrics: { message: `已复用云端会话 ${session.name}` } });
        } else {
          const blockingPending = findBlockingPendingAllocation(pendingBefore, { idempotencyKey: effectiveIdempotencyKey, reuseSession: req.reuseSession });
          if (blockingPending) {
            throw new Error(`存在待核清的挂起开卡记录（请求键 ${blockingPending.idempotencyKey ?? effectiveIdempotencyKey}，会话 ${blockingPending.sessionName}）；未核清前禁止另开新卡，请先刷新核对`);
          }
          if (req.reuseSession && req.requireVisibleSession) throw new Error('已选复用会话不可用，请重新选择');
          const acquireReq: AcquireReqWithIdem = {
            hardware: req.hardware, reuseSession: req.reuseSession || undefined,
            autoRetry: true, retryIntervalSec: 15, maxAttempts: 20, labelPrefix: 'stelaxis-comfy',
            maxRuntimeSec: req.autoStopMin ? req.autoStopMin * 60 : undefined, idempotencyKey: effectiveIdempotencyKey,
          };
          session = await provider.acquire(acquireReq, (ev) => {
            if (isDeployStale()) return;
            ctx.runs.appendLog(runId, 'info', `[抢卡] ${ev.message}`);
            ctx.runs.updateRun(runId, { metrics: { message: ev.message } });
          }, ctrl.abort.signal);
        }
        heldLock.dispose();
        checkAborted();
        ctx.runs.updateRun(runId, { session });
        const effectiveUseDrive = Boolean(req.useDrive && provider.mountStorage);
        const driveSubdir = (req.driveSubdir || 'ai-toolkit').replace(/[^a-zA-Z0-9_-]/g, '_');
        if (effectiveUseDrive) {
          await mountDriveInteractive(ctx, { runId, provider, session, driveSubdir, signal: ctrl.abort.signal, setConfirmHook: (fn) => { ctrl.confirmDriveAuth = fn; } });
          checkAborted();
        }
        ctx.runs.updateRun(runId, { status: 'installing', metrics: { message: `正在部署 ComfyUI (${preset.name} · ${comfyRef})...` } });
        const driveOutDir = toDriveOutDir(effectiveUseDrive, driveSubdir);
        const installRes = await provider.exec(session, buildInstallScript(comfyRef, effectiveNodes, preset.extraPipPackages ?? [], driveOutDir), { timeoutMs: 420_000, signal: ctrl.abort.signal });
        checkAborted();
        if (!installRes.ok) throw new Error(installRes.error || installRes.stderr || 'ComfyUI 部署失败');
        const hfToken = ctx.settings.getCore<string>('hfToken', '').trim();
        verifyManualAssets();
        if (req.cloudModelAssets?.length) {
          await ensureCloudModelAssets(ctx, { runId, session, assets: req.cloudModelAssets, hfToken, signal: ctrl.abort.signal });
          checkAborted();
        }
        ensureLinksActive(ctx, links);
        if (links.favorite) {
          const favorite = await refreshFavoriteSelection(ctx, links.favorite);
          checkAborted();
          await ensureCloudModelAssets(ctx, { runId, session, assets: [favorite.asset], hfToken, signal: ctrl.abort.signal, favorite });
          checkAborted();
        }
        if (req.syncWorkflows || mergedLoras.length > 0 || links.delivery) {
          ctx.runs.updateRun(runId, { status: 'uploading', metrics: { message: '正在同步工作流与本地 LoRA...' } });
          await syncAssets({ runId, provider, session, syncWorkflows: req.syncWorkflows, syncLoras: mergedLoras, strictMissing: true, signal: ctrl.abort.signal });
          checkAborted(); ensureLinksActive(ctx, links);
          if (links.delivery) await uploadDeliveredLora(provider, session, links.delivery, ctrl.abort.signal);
          checkAborted();
        }
        secretsUploaded = await uploadComfySecrets(provider, session, hfToken, ctrl.abort.signal);
        checkAborted();
        const startRes = await provider.exec(session, buildStartComfyScript(driveOutDir), { timeoutMs: 180_000, signal: ctrl.abort.signal });
        checkAborted();
        if (!startRes.ok) throw new Error(startRes.error || startRes.stderr || '云端 ComfyUI 启动超时');
        comfyStarted = true;
        await provider.closePortForward(req.localPort).catch(() => {});
        checkAborted();
        const fwd = await provider.openPortForward(session, 8188, req.localPort, '/system_stats');
        forwardOpened = true;
        checkAborted();
        if (!(await waitForLocalStats(req.localPort, ctrl.abort.signal))) throw new Error(`ComfyUI 本地隧道 :${req.localPort} /system_stats 探活失败`);
        checkAborted();
        ctrl.deploying = false;
        startWatchdog(runId, provider, session, startEpoch);
        ctx.runs.appendLog(runId, 'info', `[+] 云端 ComfyUI 隧道已就绪：${fwd.url}`);
        ctx.runs.updateRun(runId, { status: 'running', metrics: { forwardUrl: fwd.url, localPort: req.localPort, message: `已就绪 · ${fwd.url}`, authUrl: undefined, authAccountEmail: undefined } });
        ctx.events.emit({ type: 'comfyui.ready', runId, localUrl: fwd.url, sessionName: session.name });
        ctx.events.emit({ type: 'notification', level: 'success', title: 'ComfyUI 已就绪', body: fwd.url });
      } catch (err) {
        heldLock.dispose();
        if (ctrl.pluginDisposing) { if (activeCtrl === ctrl) clearActive(); return; }
        await handleDeployFailure({ ctx, runId, ctrl, provider, localPort: req.localPort, session, secretsUploaded, comfyStarted, forwardOpened, isStale: isDeployStale, canRollbackForward: () => canRollbackForward(runId, req.localPort), err });
        if (activeCtrl === ctrl) clearActive();
      } finally { links.delivery?.dispose(); heldLock.dispose(); }
    })();

    return { status: 200, body: { ok: true, run, idempotencyKey: effectiveIdempotencyKey } };
  };

  const restartService = async (runIdParam?: unknown) => {
    const decision = evaluateRestartTarget(ctx, runIdParam, getOwnershipState());
    if (decision.kind === 'respond') return decision.response;
    if (startingSyncLock || activeRestart !== null || activeCtrl?.deploying) return { status: 409, body: { ok: false, error: '当前有操作正在进行，请稍候' } };
    const run = decision.target;
    if (!run.session || (run.status !== 'running' && run.status !== 'failed' && run.status !== 'stopped')) {
      return { status: 400, body: { ok: false, error: '当前没有可热重启的 ComfyUI 云端实例' } };
    }
    const provider = ctx.registry.getComputeProvider(run.providerId);
    if (!provider) return { status: 400, body: { ok: false, error: '算力引擎未就绪' } };
    const myEpoch = ++opEpoch; const restartAbort = new AbortController();
    activeRestart = { epoch: myEpoch, runId: run.id, abort: restartAbort };
    const isStale = () => myEpoch !== opEpoch || restartAbort.signal.aborted;
    const localPort = getRunLocalPort(run);
    try {
      return await executeRestartService({
        ctx, run, provider, signal: restartAbort.signal, isStale,
        canRollbackForward: () => canRollbackForward(run.id, localPort), waitForLocalStats,
        armRunningWatchdog: (id, p, s) => armRunningWatchdog(id, p, s, myEpoch),
        clearActiveIfRun: (id) => { if (myEpoch === opEpoch && activeCtrl && activeCtrl.runId === id) clearActive(); },
      });
    } finally { if (activeRestart && activeRestart.epoch === myEpoch) activeRestart = null; }
  };

  // SOLE path that may call provider.release(), strictly when user explicitly passes stopSession: true
  const stop = async (opts?: unknown) => {
    const decision = evaluateStopTarget(ctx, opts, getOwnershipState());
    if (decision.kind === 'respond') return decision.response;
    const target = decision.target;
    stoppingSyncLock = true;
    try {
      ++opEpoch;
      if (activeRestart && activeRestart.runId === target.id) abortPendingRestart();
      if (activeCtrl && activeCtrl.runId === target.id) { activeCtrl.stopped = true; activeCtrl.handledByStop = true; activeCtrl.abort.abort(); clearActive(); }
      return await executeStopRun({ ctx, latest: target, stopSession: decision.stopSession });
    } finally { stoppingSyncLock = false; }
  };

  const confirmDrive = (runId?: unknown) => {
    const decision = evaluateConfirmDriveTarget(ctx, runId, activeCtrl, getOwnershipState());
    if (decision.kind === 'respond') return decision.response;
    if (activeCtrl) activeCtrl.confirmDriveAuth = undefined;
    decision.confirm();
    ctx.runs.updateRun(decision.targetId, { status: 'mounting', metrics: { message: '已确认授权，正在继续挂载...', authUrl: undefined, authAccountEmail: undefined } });
    return { status: 200, body: { ok: true } };
  };

  const reattach = async (run: RunRecord) => {
    if (activeCtrl?.runId === run.id || stoppingSyncLock) return;
    const reattachEpoch = opEpoch;
    const { provider, live, localPort } = await verifyAndReattachSession(ctx, {
      run, defaultPort: DEFAULT_COMFY_PORT, probeLocal, waitForLocalStats,
      checkOccupied: async (p) => (await checkPortAvailability(p, { isPortOccupied: deps.isPortOccupied })).occupied,
    });
    if (reattachEpoch !== opEpoch || stoppingSyncLock) { if (canRollbackForward(run.id, localPort)) await provider.closePortForward(localPort).catch(() => {}); return; }
    armRunningWatchdog(run.id, provider, live, reattachEpoch);
    ctx.runs.appendLog(run.id, 'info', `[+] 服务重启后已验活云端 ComfyUI（${live.name} :${localPort}）并恢复 15m 续期`);
  };

  const dispose = () => { ++opEpoch; abortPendingRestart(); if (activeCtrl) { activeCtrl.pluginDisposing = true; activeCtrl.abort.abort(); } clearActive(); };
  return { start, stop, restartService, confirmDrive, syncAssets, reattach, dispose, getOutputRoot, getLocalLorasDir, getWorkflowsDir };
}
