import type { PluginContext, PluginHttpRequest, PluginHttpResponse, RemoteTrainContext, RunRecord } from '@stelaxis/plugin-sdk';
import { resolveEngineProfile } from './datasetHealth.js';
import { CONTROL_CHAR_RE } from './fieldGuards.js';
import { readTrainingSecrets, redactManifestText } from './manifestRedaction.js';
import type { ActiveRunControl, TrainerRunMetrics } from './monitor.js';
import { downloadAndRegisterSample, extractSamplePathFromText } from './monitorSamples.js';
import { isProtectedGpu } from './policy.js';

const GRACEFUL_STOP_TIMEOUT_MS = 120_000;
const ON_DEMAND_SAMPLE_TIMEOUT_MS = 60_000;
const MAX_SAMPLE_PROMPT_LEN = 1000;
const TIMEOUT_MSG_RE = /timeout|timed\s*out|ETIMEDOUT|超时/i;
const FORCED_KILL_STATUS_RE = /\bSTELAXIS_GRACEFUL_STOP_STATUS=forced_kill\b/;
const NOT_RUNNING_STATUS_RE = /\bSTELAXIS_GRACEFUL_STOP_STATUS=not_running\b/;
const GRACEFUL_TIMEOUT_MSG = '优雅早停等待超时被迫终止，无法确认当前步权重已保存，已保留云卡';
const GRACEFUL_SENT_MSG = '已发送优雅早停指令，正在等待训练进程落盘当前步权重...';
const GRACEFUL_EXITED_MSG = '已发送优雅早停指令且远端进程已退出，正在回传并核验当前步权重...';

const isPlainRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isTerminalStatus = (s: string): boolean => s === 'completed' || s === 'stopped' || s === 'failed';
const fail = (status: number, error: string): PluginHttpResponse => ({ status, body: { ok: false, error } });

function isTimeoutFailure(err: unknown, message: string, exitCode?: number | null): boolean {
  if (exitCode === 124) return true;
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) return true;
  return TIMEOUT_MSG_RE.test(message);
}

function buildRemoteCtx(run: RunRecord, ctrl: ActiveRunControl, remoteRunDir: string): RemoteTrainContext {
  const driveOutputDir = ctrl.driveOutputDir ?? (typeof run.config?.driveOutputDir === 'string' ? run.config.driveOutputDir : undefined);
  return {
    runId: run.id, remoteRunDir, driveOutputDir,
    remoteDatasetDir: ctrl.remoteDatasetDir ?? `${remoteRunDir}/dataset`,
    remoteOutputDir: ctrl.remoteOutputDir ?? `${remoteRunDir}/output`,
    remoteSecretsPath: ctrl.remoteSecretsPath ?? `${remoteRunDir}/secrets.env`,
  };
}

function recordPreGracefulSnapshot(run: RunRecord, ctrl: ActiveRunControl): void {
  const metrics = run.metrics as TrainerRunMetrics | undefined;
  ctrl.gracefulStopStep = typeof metrics?.step === 'number' && Number.isFinite(metrics.step) ? metrics.step : undefined;
  const pre = ctrl.preGracefulCheckpoints ?? new Set<string>();
  const ckpt = typeof metrics?.latestCheckpoint === 'string' ? metrics.latestCheckpoint.trim() : '';
  if (ckpt) {
    pre.add(ckpt);
    const base = ckpt.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
    if (base && base !== '.' && base !== '..') pre.add(base);
  }
  ctrl.preGracefulCheckpoints = pre;
}

function pickDefaultSamplePrompt(run: RunRecord): string {
  const cfg = isPlainRecord(run.config) ? run.config : {};
  const extra = isPlainRecord(cfg.extraConfig) ? cfg.extraConfig : {};
  const list = Array.isArray(cfg.samplePrompts) ? cfg.samplePrompts : Array.isArray(extra.samplePrompts) ? extra.samplePrompts : [];
  const first = list.find((x): x is string => typeof x === 'string' && x.trim().length > 0);
  return first ? first.trim() : '';
}

async function execWithHardTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`操作执行超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`);
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs);
  });
  try { return await Promise.race([work, timeoutPromise]); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

export type CancelTrainInternalResult =
  | {
      ok: true; status: 200; runId: string;
      stopSessionRequested: boolean; sessionProtected: boolean;
      protectedReason?: 'protected_gpu' | 'reused_session';
    }
  | { ok: false; status: number; error: string };

export function createCancelTrainingInternal(
  ctx: PluginContext,
  controls: Map<string, ActiveRunControl>,
): (rawRunId: string, opts?: { stopSession?: boolean }) => CancelTrainInternalResult {
  return (rawRunId, opts) => {
    const runId = rawRunId.trim();
    if (!runId) return { ok: false, status: 400, error: '缺少 runId' };
    const ctrl = controls.get(runId);
    const run = ctx.runs.getRun(runId);
    if (!ctrl) return { ok: false, status: 404, error: '未找到活跃中的该训练任务' };
    if (ctrl.gracefulStopInFlight) return { ok: false, status: 409, error: '正在执行优雅早停指令，请稍候完成后再操作' };
    if (ctrl.cancelled || run?.status === 'cancelling') return { ok: false, status: 409, error: '任务已在强制中止中，请勿重复操作' };
    if (run && isTerminalStatus(run.status)) return { ok: false, status: 409, error: '任务已结束，无需中止' };

    const requestedStop = Boolean(opts?.stopSession);
    const sess = ctrl.session ?? run?.session ?? null;
    const hw = sess?.hardware ?? (typeof run?.config?.hardware === 'string' ? run.config.hardware : undefined);
    const protectedGpu = isProtectedGpu(hw, sess?.gpuName);
    const reusedSession = Boolean(sess?.reused || (typeof run?.config?.reuseSession === 'string' && run.config.reuseSession.trim()));
    const releaseBlocked = requestedStop && (protectedGpu || reusedSession);
    const effectiveStopSession = requestedStop && !releaseBlocked;

    ctrl.cancelled = true;
    ctrl.stopSessionRequested = effectiveStopSession;
    ctrl.abort.abort();
    if (releaseBlocked) {
      ctx.runs.appendLog(runId, 'warn', protectedGpu
        ? '[!] G4 / RTX PRO 6000 实例受保护禁止自动释放，已仅中止训练进程并保留云卡'
        : '[!] 复用云卡会话默认受保护不自动释放，已仅中止训练进程并保留云卡');
    }
    ctx.runs.updateRun(runId, {
      status: 'cancelling',
      metrics: {
        message: releaseBlocked
          ? (protectedGpu ? '正在安全中止训练（G4 受保护，保留云卡）...' : '正在安全中止训练（复用会话，保留云卡）...')
          : (effectiveStopSession ? '正在安全中止训练并释放云卡...' : '正在安全中止训练...'),
        authUrl: undefined, authAccountEmail: undefined,
      },
    });
    return {
      ok: true, status: 200, runId,
      stopSessionRequested: effectiveStopSession, sessionProtected: releaseBlocked,
      ...(releaseBlocked ? { protectedReason: protectedGpu ? 'protected_gpu' : 'reused_session' } : {}),
    };
  };
}

export function registerInterventionRoutes(
  ctx: PluginContext,
  controls: Map<string, ActiveRunControl>,
  cancelInternal?: (rawRunId: string, opts?: { stopSession?: boolean }) => CancelTrainInternalResult,
): void {
  const cancelFn = cancelInternal ?? createCancelTrainingInternal(ctx, controls);
  ctx.registerRoute({
    method: 'POST',
    path: '/runs/:id/graceful-stop',
    handler: async (req) => {
      const runId = (req.params.id ?? '').trim();
      if (!runId) return fail(400, '缺少任务 ID');
      const run = ctx.runs.getRun(runId);
      if (!run || run.pluginId !== ctx.pluginId) return fail(404, '找不到指定的训练任务');
      const ctrl = controls.get(runId);
      if (ctrl?.gracefulStopInFlight || ctrl?.gracefulStopRequested) return fail(409, '优雅早停已在执行中，请勿重复点击');
      if (ctrl?.cancelled || run.status === 'cancelling') return fail(409, '任务正在强制中止中，无法执行优雅早停');
      if (ctrl?.recoveryStarted) return fail(409, '任务已进入收尾回收阶段，无法执行优雅早停');
      if (run.status !== 'running') return fail(409, `当前任务状态（${run.status}）不支持优雅早停，仅运行中可执行`);
      const provider = ctrl?.provider ?? ctx.registry.getComputeProvider(run.providerId);
      const session = ctrl?.session ?? run.session;
      const remoteRunDir = ctrl?.remoteRunDir ?? run.remoteRunDir ?? '';
      if (!ctrl || !provider || !session || !remoteRunDir) return fail(409, '当前任务无活跃云端会话，无法执行优雅早停');
      const engine = ctrl.engine ?? (run.engineId ? ctx.registry.getTrainingEngine(run.engineId) : null);
      if (!engine || typeof engine.buildGracefulStopScript !== 'function') return fail(400, '当前训练引擎不支持优雅早停保存权重');

      recordPreGracefulSnapshot(run, ctrl);
      ctrl.gracefulStopRequested = true;
      ctrl.gracefulStopInFlight = true;
      ctrl.gracefulStopSucceeded = false;
      ctrl.gracefulStopFailed = undefined;
      ctrl.gracefulStopOutcome = undefined;
      ctrl.gracefulStopCommandSent = false;
      let releaseWaiter: (() => void) | undefined;
      ctrl.gracefulStopPromise = new Promise<void>((resolve) => { releaseWaiter = resolve; });
      ctx.runs.appendLog(runId, 'warn', `[*] ${GRACEFUL_SENT_MSG}`);
      ctx.runs.updateRun(runId, { metrics: { message: GRACEFUL_SENT_MSG } });

      const failGraceful = (finalMsg: string, isTimeout: boolean, outcome: 'forced_kill' | 'not_running' | 'failed'): PluginHttpResponse => {
        ctrl.gracefulStopOutcome = outcome;
        ctrl.gracefulStopFailed = finalMsg;
        ctrl.gracefulStopInFlight = false;
        ctx.runs.appendLog(runId, 'error', `[!] ${finalMsg}`);
        ctx.runs.updateRun(runId, {
          status: 'failed',
          metrics: { message: finalMsg, autoStopped: false, authUrl: undefined, authAccountEmail: undefined },
        });
        ctrl.wakePoll?.();
        ctrl.abort.abort();
        return { status: isTimeout ? 504 : 502, body: { ok: false, runId, autoStopped: false, gracefulStopOutcome: outcome, error: finalMsg } };
      };
      const secrets = readTrainingSecrets(ctx);
      const failByReason = (rawReason: string, timedOut: boolean): PluginHttpResponse => {
        const reason = redactManifestText(rawReason, secrets);
        return failGraceful(
          timedOut ? `${GRACEFUL_TIMEOUT_MSG}（${reason}）` : `优雅早停保存权重失败（已保留云卡未释放）：${reason}`,
          timedOut,
          timedOut ? 'forced_kill' : 'failed',
        );
      };

      try {
        const script = engine.buildGracefulStopScript(buildRemoteCtx(run, ctrl, remoteRunDir));
        const execRes = await execWithHardTimeout(
          provider.exec(session, script, { timeoutMs: GRACEFUL_STOP_TIMEOUT_MS, ignoreCancel: true }),
          GRACEFUL_STOP_TIMEOUT_MS,
        );
        const out = `${execRes.stdout ?? ''}\n${execRes.stderr ?? ''}`;
        if (execRes.exitCode === 124 || FORCED_KILL_STATUS_RE.test(out)) return failGraceful(GRACEFUL_TIMEOUT_MSG, true, 'forced_kill');
        if (NOT_RUNNING_STATUS_RE.test(out)) {
          return failGraceful('优雅早停保存权重失败（已保留云卡未释放）：未检测到运行中的训练进程，无法确认当前步权重已保存', false, 'not_running');
        }
        if (!execRes.ok || (execRes.exitCode !== null && execRes.exitCode !== 0)) {
          const reason = execRes.error || execRes.stderr || `早停脚本异常退出（退出码 ${execRes.exitCode ?? '未知'}）`;
          return failByReason(reason, isTimeoutFailure(null, reason, execRes.exitCode));
        }
        ctrl.gracefulStopCommandSent = true;
        ctrl.gracefulStopOutcome = 'exited_gracefully';
        ctrl.gracefulStopSucceeded = true;
        ctrl.gracefulStopInFlight = false;
        ctx.runs.appendLog(runId, 'info', `[+] ${GRACEFUL_EXITED_MSG}`);
        const curStatus = ctx.runs.getRun(runId)?.status;
        if (!curStatus || !isTerminalStatus(curStatus)) ctx.runs.updateRun(runId, { metrics: { message: GRACEFUL_EXITED_MSG } });
        ctrl.wakePoll?.();
        return {
          status: 200,
          body: {
            ok: true, runId, status: curStatus ?? 'running',
            gracefulStopRequested: true, gracefulStopOutcome: 'exited_gracefully', message: GRACEFUL_EXITED_MSG,
          },
        };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return failByReason(reason, isTimeoutFailure(err, reason));
      } finally {
        ctrl.gracefulStopInFlight = false;
        releaseWaiter?.();
      }
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/runs/:id/sample-now',
    handler: async (req) => {
      const runId = (req.params.id ?? '').trim();
      if (!runId) return fail(400, '缺少任务 ID');
      if (req.body !== undefined && req.body !== null && !isPlainRecord(req.body)) return fail(400, '请求体必须为 JSON 对象');
      const rawPrompt = isPlainRecord(req.body) ? req.body.prompt : undefined;
      if (rawPrompt !== undefined && rawPrompt !== null) {
        if (typeof rawPrompt !== 'string') return fail(400, '采样提示词 prompt 必须为字符串');
        if (CONTROL_CHAR_RE.test(rawPrompt)) return fail(400, '采样提示词包含非法控制字符');
        if (rawPrompt.length > MAX_SAMPLE_PROMPT_LEN) return fail(400, `采样提示词过长（上限 ${MAX_SAMPLE_PROMPT_LEN} 字符）`);
      }

      const run = ctx.runs.getRun(runId);
      if (!run || run.pluginId !== ctx.pluginId) return fail(404, '找不到指定的训练任务');
      const ctrl = controls.get(runId);
      if (ctrl?.gracefulStopInFlight || ctrl?.gracefulStopRequested) return fail(409, '任务正在优雅早停中，无法执行按需采样');
      if (ctrl?.cancelled || run.status === 'cancelling') return fail(409, '任务正在中止中，无法执行按需采样');
      if (ctrl?.recoveryStarted) return fail(409, '任务已进入收尾回收阶段，无法执行按需采样');
      if (run.status !== 'running') return fail(409, `当前任务状态（${run.status}）不可采样，仅运行中支持按需采样`);
      if (!ctrl) return fail(409, '当前任务无活跃监控会话，无法执行按需采样');
      if (ctrl.sampleInFlight) return fail(409, '已有按需采样正在执行，请稍候');

      const provider = ctrl.provider ?? ctx.registry.getComputeProvider(run.providerId);
      const session = ctrl.session ?? run.session;
      const remoteRunDir = ctrl.remoteRunDir ?? run.remoteRunDir ?? '';
      if (!provider || !session || !remoteRunDir) return fail(409, '当前任务无活跃云端会话，无法执行按需采样');
      const engine = ctrl.engine ?? (run.engineId ? ctx.registry.getTrainingEngine(run.engineId) : null);
      if (!engine || typeof engine.buildOnDemandSampleScript !== 'function') return fail(400, '当前训练引擎不支持训练中按需采样');

      const secrets = readTrainingSecrets(ctx);
      const redact = (text: string) => redactManifestText(text, secrets);
      ctrl.sampleInFlight = true;
      try {
        if (run.config?.supportsMidSampling === false) return fail(400, '当前模型画像不支持训练中按需采样');
        const profileId = ctrl.profileId || (typeof run.config?.profileId === 'string' && run.config.profileId.trim()
          ? run.config.profileId.trim() : typeof run.config?.recipeId === 'string' ? run.config.recipeId.trim() : '');
        if (profileId) {
          const resolved = await resolveEngineProfile(engine, profileId);
          if (resolved?.profile.capabilities.supportsMidSampling === false) return fail(400, '当前模型画像不支持训练中按需采样');
        }
        if (ctrl.cancelled || ctrl.gracefulStopInFlight || ctrl.gracefulStopRequested || ctrl.recoveryStarted || ctx.runs.getRun(runId)?.status !== 'running') {
          return fail(409, '任务已进入停止或收尾流程，无法执行按需采样');
        }
        const prompt = typeof rawPrompt === 'string' ? rawPrompt.trim() : pickDefaultSamplePrompt(run);
        const script = engine.buildOnDemandSampleScript(buildRemoteCtx(run, ctrl, remoteRunDir), prompt);
        const execRes = await execWithHardTimeout(
          provider.exec(session, script, { timeoutMs: ON_DEMAND_SAMPLE_TIMEOUT_MS, signal: ctrl.abort.signal }),
          ON_DEMAND_SAMPLE_TIMEOUT_MS,
        );
        if (!execRes.ok || (execRes.exitCode !== null && execRes.exitCode !== 0)) {
          const reason = execRes.error || execRes.stderr || `按需采样脚本退出码 ${execRes.exitCode ?? '未知'}`;
          return { status: isTimeoutFailure(null, reason, execRes.exitCode) ? 504 : 502, body: { ok: false, error: redact(reason) } };
        }

        ctx.runs.appendLog(runId, 'info', `[+] 已触发按需采样${prompt ? `（${redact(prompt).slice(0, 80)}）` : ''}`);
        const detectedPath =
          extractSamplePathFromText(execRes.stdout, engine) ?? extractSamplePathFromText(execRes.stderr, engine);
        if (detectedPath) {
          const latestRun = ctx.runs.getRun(runId) ?? run;
          const dl = await downloadAndRegisterSample({
            ctx, runId, provider, session, remotePath: detectedPath,
            step: latestRun.metrics?.step ?? 0, signal: ctrl.abort.signal, dedupeSet: ctrl.sampleDedupeSet,
          });
          if (dl.ok && dl.sample) {
            return { status: 200, body: { ok: true, runId, requested: true, prompt: redact(prompt), message: '按需采样已完成并加入预览画廊', sample: dl.sample, previewUrl: dl.previewUrl } };
          }
          ctx.runs.appendLog(runId, 'warn', redact(`[!] 按需采样图回传跳过（${detectedPath}）：${dl.error || '未知原因'}`));
        }
        return { status: 200, body: { ok: true, runId, requested: true, prompt: redact(prompt), message: '已下发按需采样请求，生成后将自动出现在预览画廊' } };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return fail(isTimeoutFailure(err, reason) ? 504 : 502, redact(reason));
      } finally { ctrl.sampleInFlight = false; }
    },
  });

  const handleCancel = (req: PluginHttpRequest): PluginHttpResponse => {
    const body = isPlainRecord(req.body) ? req.body : {};
    const runId = (req.params.id ?? (typeof body.runId === 'string' ? body.runId : '')).trim();
    const res = cancelFn(runId, { stopSession: Boolean(body.stopSession) });
    if (!res.ok) return fail(res.status, res.error);
    return {
      body: {
        ok: true, runId: res.runId, stopSessionRequested: res.stopSessionRequested, sessionProtected: res.sessionProtected,
        ...(res.protectedReason ? { protectedReason: res.protectedReason } : {}),
      },
    };
  };

  ctx.registerRoute({ method: 'POST', path: '/cancel', handler: handleCancel });
  ctx.registerRoute({ method: 'POST', path: '/runs/:id/cancel', handler: handleCancel });
}
