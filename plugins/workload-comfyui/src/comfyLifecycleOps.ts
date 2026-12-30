import {protectedSession} from './monitor.js';
import type { ComfyLaunchRequest } from './comfyPresets.js';
import { normalizeComfyFallbacks } from './fallbackTiers.js';
import { rollbackStartup, type ComputeProvider, type ComputeSession, type PluginContext, type RunRecord } from '@stelaxis/plugin-sdk';
import { classifyReleaseFailureStatus } from './comfyProviderInspect.js';
import { buildStartComfyScript } from './comfyScripts.js';
import {
  getRunLocalPort, isTunnelClosePending, withComfyMetrics, type ComfyControl,
} from './comfyTargetGuard.js';

export {
  ACTIVE_DEPLOY_STATUSES, evaluateConfirmDriveTarget, evaluateRestartTarget, evaluateStopTarget,
  getRunLocalPort, isTunnelClosePending, listPluginComfyRuns,
  type ComfyControl, type ConfirmDriveDecision, type ControlTargetDecision,
  type RunnerOwnershipState, type StopTargetDecision,
} from './comfyTargetGuard.js';

export const toDriveOutDir = (useDrive: boolean | undefined, subdir: string | undefined): string | undefined =>
  useDrive ? `/content/drive/MyDrive/${(subdir || 'stelaxis').replace(/[^a-zA-Z0-9_-]/g, '_')}/comfyui_output` : undefined;

export const clearedRunMetrics = (message: string, tunnelClosePending?: true): RunRecord['metrics'] => withComfyMetrics({
  forwardUrl: undefined, message, autoStopped: false, authUrl: undefined, authAccountEmail: undefined, tunnelClosePending,
});

export interface RestartServiceDeps {
  ctx: PluginContext; run: RunRecord; provider: ComputeProvider; signal: AbortSignal;
  isStale: () => boolean; canRollbackForward: () => boolean;
  waitForLocalStats: (localPort: number, signal?: AbortSignal) => Promise<boolean>;
  clearActiveIfRun: (runId: string) => void;
  armRunningWatchdog: (runId: string, provider: ComputeProvider, session: ComputeSession) => void;
}

const STALE_RESTART_MSG = '操作已被停止取代，已忽略过期热重启结果';

export async function handleDeployFailure(opts: {
  ctx: PluginContext; runId: string; ctrl: ComfyControl; provider: ComputeProvider; localPort: number;
  accountId?: string; req: ComfyLaunchRequest;
  session: ComputeSession | null; comfyStarted: boolean; forwardOpened: boolean;
  isStale: () => boolean; canRollbackForward: () => boolean; err: unknown;
}) {
  const { ctx, runId, ctrl, provider, localPort, session } = opts;
  const msg = opts.err instanceof Error ? opts.err.message : String(opts.err);
  ctx.runs.appendLog(runId, 'error', `[!] ComfyUI 启动失败：${msg}`);
  if (opts.forwardOpened && (!opts.isStale() || opts.canRollbackForward())) {
    await provider.closePortForward(localPort).catch(() => {});
  }
  if (session && !opts.comfyStarted && !ctrl.handledByStop && opts.accountId) {
    const allowedFallbacks = !opts.req.reuseSession
      ? normalizeComfyFallbacks(opts.req.hardware, opts.req.fallbackTiers, opts.req.minVramMib ?? 0)
      : [];
    const rollbackHardware = session.hardware === opts.req.hardware || allowedFallbacks.some((tier) => tier === session.hardware)
      ? session.hardware : opts.req.hardware;
    await rollbackStartup(ctx, { provider, session, runId, accountId: opts.accountId,
      hardware: rollbackHardware, requestedReuse: !!opts.req.reuseSession });
  } else if (session && !ctrl.stopped) ctx.runs.appendLog(runId, 'warn', '已保留云端会话 ' + session.name);
  if (!ctrl.handledByStop) {
    if (opts.isStale()) {
      const curStatus = ctx.runs.getRun(runId)?.status;
      if (curStatus !== 'stopped' && curStatus !== 'failed') ctx.runs.updateRun(runId, { status: 'stopped', metrics: clearedRunMetrics('已中止部署') });
    } else ctx.runs.updateRun(runId, { status: 'failed', metrics: clearedRunMetrics(msg) });
  }
}

export async function executeRestartService(deps: RestartServiceDeps) {
  const { ctx, run, provider } = deps;
  const session = run.session;
  if (!session) return { status: 400, body: { ok: false, error: '当前没有可热重启的 ComfyUI 云端实例' } };
  const localPort = getRunLocalPort(run);
  let openedForward = false;

  const staleResult = () => ({ status: 409, body: { ok: false, stale: true, runId: run.id, error: STALE_RESTART_MSG } });
  const rollbackIfOpened = async () => {
    if (!openedForward) return;
    openedForward = false;
    if (deps.canRollbackForward()) await provider.closePortForward(localPort).catch(() => {});
  };
  const checkStale = async () => { if (!deps.isStale()) return null; await rollbackIfOpened(); return staleResult(); };

  const failRestart = async (errDetail: string, closeForward: boolean) => {
    const staleBefore = await checkStale(); if (staleBefore) return staleBefore;
    if (closeForward) { openedForward = false; await provider.closePortForward(localPort).catch(() => {}); }
    const staleAfter = await checkStale(); if (staleAfter) return staleAfter;
    deps.clearActiveIfRun(run.id);
    const msg = `热重启失败（云卡 ${session.name} 已保留）：${errDetail}`;
    ctx.runs.appendLog(run.id, 'error', `[!] ${msg}`);
    ctx.runs.updateRun(run.id, { status: 'failed', session, metrics: clearedRunMetrics(msg) });
    return { status: 502, body: { ok: false, runId: run.id, sessionPreserved: true, sessionName: session.name, error: errDetail } };
  };

  const stale0 = await checkStale(); if (stale0) return stale0;
  const cfg = run.config as { useDrive?: boolean; driveSubdir?: string };
  const probeOnly=protectedSession(session);
  ctx.runs.appendLog(run.id,'info',probeOnly?'核实受保护服务，保留原进程与队列':'正在恢复 ComfyUI 服务');
  let res: { ok: boolean; error?: string; stderr?: string };
  try {
    const script=probeOnly?'curl -fsS --max-time 4 http://127.0.0.1:8188/system_stats >/dev/null':
      buildStartComfyScript(toDriveOutDir(cfg.useDrive,cfg.driveSubdir));
    res=await provider.exec(session,script,{timeoutMs:180_000,signal:deps.signal});
  } catch (err) {
    const staleErr = await checkStale(); if (staleErr) return staleErr;
    return failRestart(err instanceof Error ? err.message : '热重启 ComfyUI 异常', true);
  }
  const staleAfterExec = await checkStale(); if (staleAfterExec) return staleAfterExec;
  if (!res.ok) return failRestart(res.error || res.stderr || '热重启 ComfyUI 失败', true);

  const hadActiveTunnel = run.status === 'running' && Boolean(run.metrics.forwardUrl);
  let alive = hadActiveTunnel ? await deps.waitForLocalStats(localPort, deps.signal) : false;
  const staleAfterFirstProbe = await checkStale(); if (staleAfterFirstProbe) return staleAfterFirstProbe;

  let localUrl = run.metrics.forwardUrl || `http://127.0.0.1:${localPort}`;
  if (!alive) {
    await provider.closePortForward(localPort).catch(() => {});
    const staleBeforeOpen = await checkStale(); if (staleBeforeOpen) return staleBeforeOpen;
    try { localUrl = (await provider.openPortForward(session, 8188, localPort, '/system_stats')).url; openedForward = true; }
    catch (err) {
      const staleOpenErr = await checkStale(); if (staleOpenErr) return staleOpenErr;
      return failRestart(err instanceof Error ? err.message : '热重启后重建隧道失败', false);
    }
    const staleAfterOpen = await checkStale(); if (staleAfterOpen) return staleAfterOpen;
    alive = await deps.waitForLocalStats(localPort, deps.signal);
    const staleAfterProbe = await checkStale(); if (staleAfterProbe) return staleAfterProbe;
    if (!alive) return failRestart(`热重启后 /system_stats 探活失败（:${localPort}）`, true);
  }

  const staleBeforeCommit = await checkStale(); if (staleBeforeCommit) return staleBeforeCommit;
  deps.armRunningWatchdog(run.id, provider, session);
  ctx.runs.updateRun(run.id, { status: 'running', finishedAt: null, session, metrics: { ...clearedRunMetrics(`已就绪 · ${localUrl}`), forwardUrl: localUrl, localPort } });
  ctx.runs.appendLog(run.id, 'info', `[+] 热重启成功，云端 ComfyUI 已就绪：${localUrl}`);
  ctx.events.emit({ type: 'comfyui.ready', runId: run.id, localUrl, sessionName: session.name });
  return { status: 200, body: { ok: true, runId: run.id, localUrl, sessionName: session.name } };
}

async function retryPendingTunnelClose(ctx: PluginContext, latest: RunRecord, stopSession: boolean) {
  const localPort = getRunLocalPort(latest);
  const provider = ctx.registry.getComputeProvider(latest.providerId);
  let closeError: string | null = null;
  if (!provider) closeError = '算力引擎未就绪，无法关闭本地隧道';
  else {
    try { await provider.closePortForward(localPort); }
    catch (err) { closeError = err instanceof Error ? err.message : String(err); }
  }
  if (closeError !== null) {
    const errText = closeError || '关闭本地隧道失败';
    const failMsg = `本地隧道关闭失败（云卡此前已释放，请检查本地端口 :${localPort} 并重试关闭隧道）：${errText}`;
    ctx.runs.appendLog(latest.id, 'error', `[!] ${failMsg}`);
    ctx.runs.updateRun(latest.id, {
      status: 'failed', session: null,
      metrics: withComfyMetrics({ ...clearedRunMetrics(failMsg, true), localPort }),
    });
    return { status: 502, body: { ok: false, stopSession, released: false, tunnelClosed: false, sessionPreserved: false, error: errText } };
  }
  ctx.runs.appendLog(latest.id, 'info', `[+] 已关闭本地隧道 :${localPort}（云卡此前已释放）`);
  ctx.runs.updateRun(latest.id, { status: 'stopped', session: null, metrics: clearedRunMetrics('已关闭本地隧道（云卡此前已释放）') });
  return { status: 200, body: { ok: true, stopSession, released: false } };
}

export async function executeStopRun(opts: { ctx: PluginContext; latest: RunRecord | null | undefined; stopSession: boolean }) {
  const { ctx, latest, stopSession } = opts;
  if (!latest) return { status: 200, body: { ok: true, stopSession, released: false } };
  const session = latest.session;
  if (!session) {
    if (isTunnelClosePending(latest)) return retryPendingTunnelClose(ctx, latest, stopSession);
    ctx.runs.updateRun(latest.id, { status: 'stopped', metrics: clearedRunMetrics('已中止部署') });
    return { status: 200, body: { ok: true, stopSession, released: false } };
  }

  if(stopSession&&protectedSession(session))return {status:409,body:{ok:false,stopSession,released:false,
    tunnelClosed:false,sessionPreserved:true,sessionName:session.name,error:'受保护会话保持连接'}};
  const localPort = getRunLocalPort(latest);
  const failStop = (
    status: 409 | 502, sessionToKeep: ComputeSession | null, failMsg: string, logLine: string,
    body: { stopSession: boolean; released: boolean; tunnelClosed: boolean; sessionPreserved: boolean; error: string },
    pendingTunnelClose?: true,
  ) => {
    ctx.runs.appendLog(latest.id, 'error', logLine);
    ctx.runs.updateRun(latest.id, {
      status: 'failed', session: sessionToKeep,
      metrics: pendingTunnelClose ? withComfyMetrics({ ...clearedRunMetrics(failMsg, true), localPort }) : clearedRunMetrics(failMsg),
    });
    return { status, body: { ok: false, ...body, sessionName: session.name } };
  };

  const provider = ctx.registry.getComputeProvider(latest.providerId);
  let tunnelClosed = false; let closeError: string | null = null;
  if (!provider) closeError = '算力引擎未就绪，无法关闭本地隧道';
  else { try { await provider.closePortForward(localPort); tunnelClosed = true; } catch (err) { closeError = err instanceof Error ? err.message : String(err); } }

  if (!stopSession) {
    if (!tunnelClosed) {
      const errText = closeError || '关闭本地隧道失败';
      return failStop(502, session, `关闭本地隧道失败（云卡 ${session.name} 已保留，可重试停止或热重启恢复）：${errText}`, `[!] 关闭本地隧道失败（云卡 ${session.name} 已保留）：${errText}`,
        { stopSession: false, released: false, tunnelClosed: false, sessionPreserved: true, error: errText });
    }
    ctx.runs.updateRun(latest.id, { status: 'stopped', session, metrics: clearedRunMetrics('已关闭隧道（保留云卡）') });
    return { status: 200, body: { ok: true, stopSession: false, released: false } };
  }

  let released = false; let releaseErr: unknown = null;
  if (!provider) releaseErr = new Error('算力引擎未就绪，无法释放云卡');
  else { try { await provider.release(session); released = true; } catch (err) { releaseErr = err; } }

  if (!released) {
    const releaseError = releaseErr instanceof Error ? releaseErr.message : String(releaseErr);
    const errDetail = tunnelClosed ? releaseError : `关闭本地隧道失败（${closeError || '未知错误'}）；且云卡释放失败：${releaseError}`;
    const failMsg = tunnelClosed
      ? `已关闭隧道，但云卡释放失败（会话已保留，可核对或复用恢复）：${releaseError}`
      : `关闭本地隧道失败（${closeError || '未知错误'}），且云卡释放失败（会话已保留，可核对、重试停止或热重启恢复）：${releaseError}`;
    return failStop(classifyReleaseFailureStatus(releaseErr, releaseError), session, failMsg, `[!] 云卡 ${session.name} 释放失败（会话已保留）：${errDetail}`,
      { stopSession: true, released: false, tunnelClosed, sessionPreserved: true, error: errDetail });
  }

  if (!tunnelClosed) {
    const errText = closeError || '关闭本地隧道失败';
    return failStop(502, null, `已释放云卡，但关闭本地隧道失败（请检查本地端口 :${localPort}）：${errText}`, `[!] 云卡 ${session.name} 已释放，但关闭本地隧道失败：${errText}`,
      { stopSession: true, released: true, tunnelClosed: false, sessionPreserved: false, error: errText }, true);
  }

  ctx.runs.updateRun(latest.id, { status: 'stopped', session: null, metrics: clearedRunMetrics('已关闭隧道并释放云卡') });
  return { status: 200, body: { ok: true, stopSession: true, released: true } };
}
