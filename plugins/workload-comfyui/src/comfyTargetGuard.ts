import type { PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import { DEFAULT_COMFY_PORT } from './portProbe.js';

export const INVALID_RUN_ID_ERROR = '无效的任务编号 runId，未影响当前运行中的任务';
export const INVALID_BODY_ERROR = '无效的请求参数格式，未影响当前运行中的任务';
export const INVALID_STOP_SESSION_ERROR = '无效的停止选项 stopSession，未影响当前运行中的任务';
export const UNKNOWN_RUN_ID_ERROR = '找不到对应的 ComfyUI 任务记录，未影响当前运行中的任务';

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;

export type ComfyRunMetrics = RunRecord['metrics'] & { tunnelClosePending?: boolean };

export interface ComfyControl {
  serviceObserved?: boolean;
  runId: string; epoch: number; abort: AbortController; deploying: boolean;
  stopped?: boolean; handledByStop?: boolean; pluginDisposing?: boolean;
  confirmDriveAuth?: () => void; extendTimer?: ReturnType<typeof setInterval>;
}

export const ACTIVE_DEPLOY_STATUSES = new Set([
  'preflight', 'grabbing', 'mounting', 'awaiting_auth', 'downloading', 'uploading', 'installing', 'cancelling',
]);

export interface RunnerOwnershipState {
  activeCtrlRunId: string | null; activeRestartRunId: string | null; startingSyncLock: boolean; stoppingSyncLock: boolean;
}

export interface ControlHttpResponse {
  status: number;
  body: Record<string, unknown>;
}

export type ParsedJsonObjectResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; response: ControlHttpResponse };

export type ParsedTargetRunId =
  | { ok: true; kind: 'omitted'; runId: undefined }
  | { ok: true; kind: 'explicit'; runId: string }
  | { ok: false; response: ControlHttpResponse };

export type ParsedStopSession =
  | { ok: true; stopSession: boolean }
  | { ok: false; response: ControlHttpResponse };

export type ParsedControlBody =
  | { ok: true; body: Record<string, unknown>; target: Extract<ParsedTargetRunId, { ok: true }> }
  | { ok: false; response: ControlHttpResponse };

export type ParsedStopOptions =
  | { ok: true; target: Extract<ParsedTargetRunId, { ok: true }>; stopSession: boolean }
  | { ok: false; response: ControlHttpResponse };

export type ControlTargetDecision =
  | { kind: 'proceed'; target: RunRecord }
  | { kind: 'respond'; response: ControlHttpResponse };

export type StopTargetDecision =
  | { kind: 'proceed'; target: RunRecord; stopSession: boolean }
  | { kind: 'respond'; response: ControlHttpResponse };

export type ConfirmDriveDecision =
  | { kind: 'proceed'; targetId: string; confirm: () => void }
  | { kind: 'respond'; response: ControlHttpResponse };

const respond = (status: number, body: Record<string, unknown>): { kind: 'respond'; response: ControlHttpResponse } =>
  ({ kind: 'respond', response: { status, body } });
const staleReject = (status: 404 | 409, runId: string, error: string) =>
  respond(status, { ok: false, stale: true, runId, error });

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function buildInvalidTargetResponse(error = INVALID_RUN_ID_ERROR): ControlHttpResponse {
  return { status: 400, body: { ok: false, stale: true, invalidTarget: true, error } };
}

export function parseControlJsonObject(rawBody: unknown): ParsedJsonObjectResult {
  if (rawBody === undefined) return { ok: true, body: {} };
  if (!isPlainObject(rawBody)) return { ok: false, response: buildInvalidTargetResponse(INVALID_BODY_ERROR) };
  return { ok: true, body: rawBody };
}

export function parseOptionalTargetRunId(rawRunId: unknown, hasOwnRunId = true): ParsedTargetRunId {
  if (!hasOwnRunId || rawRunId === undefined) return { ok: true, kind: 'omitted', runId: undefined };
  if (
    typeof rawRunId !== 'string'
    || rawRunId.length === 0
    || rawRunId.trim() !== rawRunId
    || CONTROL_CHAR_RE.test(rawRunId)
  ) {
    return { ok: false, response: buildInvalidTargetResponse(INVALID_RUN_ID_ERROR) };
  }
  return { ok: true, kind: 'explicit', runId: rawRunId };
}

export function parseOptionalStopSession(raw: unknown): ParsedStopSession {
  if (raw === undefined) return { ok: true, stopSession: false };
  if (typeof raw === 'boolean') return { ok: true, stopSession: raw };
  return { ok: false, response: buildInvalidTargetResponse(INVALID_STOP_SESSION_ERROR) };
}

export function parseControlRequestBody(rawBody: unknown): ParsedControlBody {
  const obj = parseControlJsonObject(rawBody);
  if (!obj.ok) return obj;
  const hasOwnRunId = Object.prototype.hasOwnProperty.call(obj.body, 'runId');
  const target = parseOptionalTargetRunId(hasOwnRunId ? obj.body.runId : undefined, hasOwnRunId);
  if (!target.ok) return target;
  return { ok: true, body: obj.body, target };
}

export function parseStopOptions(rawOpts: unknown): ParsedStopOptions {
  const parsed = parseControlRequestBody(rawOpts);
  if (!parsed.ok) return parsed;
  const hasOwnStop = Object.prototype.hasOwnProperty.call(parsed.body, 'stopSession');
  const stopRes = parseOptionalStopSession(hasOwnStop ? parsed.body.stopSession : undefined);
  if (!stopRes.ok) return stopRes;
  return { ok: true, target: parsed.target, stopSession: stopRes.stopSession };
}

export function lookupPluginComfyRun(ctx: PluginContext, runId: string): RunRecord | null {
  const rec = ctx.runs.getRun(runId);
  return rec && rec.pluginId === ctx.pluginId && rec.kind === 'comfyui' ? rec : null;
}

export function isTunnelClosePending(run: RunRecord | null | undefined): boolean {
  return (run?.metrics as ComfyRunMetrics | undefined)?.tunnelClosePending === true;
}

export function withComfyMetrics(patch: ComfyRunMetrics): RunRecord['metrics'] {
  return patch as RunRecord['metrics'];
}

export const getRunLocalPort = (run: RunRecord): number => {
  if (typeof run.metrics?.localPort === 'number' && Number.isInteger(run.metrics.localPort)) return run.metrics.localPort;
  const cfgPort = (run.config as { localPort?: unknown } | undefined)?.localPort;
  return typeof cfgPort === 'number' && Number.isInteger(cfgPort) ? cfgPort : DEFAULT_COMFY_PORT;
};

const getRunSessionRef = (run: RunRecord): string | undefined => {
  if (run.session?.name) return run.session.name;
  const reuse = (run.config as { reuseSession?: unknown } | undefined)?.reuseSession;
  return typeof reuse === 'string' && reuse.trim() ? reuse.trim() : undefined;
};

export const listPluginComfyRuns = (ctx: PluginContext, limit = 50): RunRecord[] =>
  ctx.runs.listRuns({ kind: 'comfyui', pluginId: ctx.pluginId, limit }).filter((r) => r.kind === 'comfyui' && r.pluginId === ctx.pluginId);

const isNewerRun = (other: RunRecord, target: RunRecord, recent: RunRecord[]): boolean => {
  if (typeof other.startedAt === 'number' && typeof target.startedAt === 'number' && other.startedAt !== target.startedAt) return other.startedAt > target.startedAt;
  const oi = recent.findIndex((r) => r.id === other.id);
  const ti = recent.findIndex((r) => r.id === target.id);
  return oi >= 0 && (ti < 0 || oi < ti);
};

const sharesPortOrSession = (other: RunRecord, target: RunRecord): boolean => {
  if (getRunLocalPort(other) === getRunLocalPort(target)) return true;
  const targetSess = getRunSessionRef(target);
  return Boolean(targetSess && (other.session?.name === targetSess || getRunSessionRef(other) === targetSess));
};

const isActiveTarget = (run: RunRecord, mem: RunnerOwnershipState): boolean =>
  run.status === 'running' || ACTIVE_DEPLOY_STATUSES.has(run.status) || mem.activeCtrlRunId === run.id || mem.activeRestartRunId === run.id;

const hasOtherActiveRun = (target: RunRecord, recent: RunRecord[], mem: RunnerOwnershipState): boolean => Boolean(
  (mem.activeCtrlRunId && mem.activeCtrlRunId !== target.id)
  || (mem.activeRestartRunId && mem.activeRestartRunId !== target.id)
  || recent.some((r) => r.id !== target.id && (r.status === 'running' || ACTIVE_DEPLOY_STATUSES.has(r.status))),
);

const hasNewerConflictingRun = (target: RunRecord, recent: RunRecord[]): boolean =>
  recent.some((r) => r.id !== target.id && isNewerRun(r, target, recent) && sharesPortOrSession(r, target));

export function evaluateStopTarget(ctx: PluginContext, rawOpts: unknown, mem: RunnerOwnershipState): StopTargetDecision {
  const parsed = parseStopOptions(rawOpts);
  if (!parsed.ok) return { kind: 'respond', response: parsed.response };
  const stopSession = parsed.stopSession;
  const explicitId = parsed.target.kind === 'explicit' ? parsed.target.runId : undefined;
  const found = explicitId ? lookupPluginComfyRun(ctx, explicitId) : undefined;
  if (explicitId && !found) return staleReject(404, explicitId, UNKNOWN_RUN_ID_ERROR);
  const recent = listPluginComfyRuns(ctx);
  const target = found
    ?? (mem.activeCtrlRunId ? lookupPluginComfyRun(ctx, mem.activeCtrlRunId) ?? undefined : undefined)
    ?? (mem.activeRestartRunId ? lookupPluginComfyRun(ctx, mem.activeRestartRunId) ?? undefined : undefined)
    ?? recent.find((r) => r.status === 'running' || ACTIVE_DEPLOY_STATUSES.has(r.status))
    ?? recent[0];
  if (!target) {
    return mem.startingSyncLock
      ? respond(409, { ok: false, error: '当前有 ComfyUI 正在启动中，请稍后重试' })
      : respond(200, { ok: true, stopSession, released: false });
  }
  if (hasOtherActiveRun(target, recent, mem) || (mem.startingSyncLock && !isActiveTarget(target, mem))) {
    return staleReject(409, target.id, '该 ComfyUI 任务已失效，当前已有其他活跃任务正在运行、部署或重启，未执行停止');
  }
  if (hasNewerConflictingRun(target, recent)) {
    return staleReject(409, target.id, '该端口或云端会话已被更新的 ComfyUI 任务接管，已拒绝旧任务的停止请求');
  }
  if (mem.stoppingSyncLock) return respond(409, { ok: false, error: '当前正在停止 ComfyUI，请稍后重试' });
  if ((target.status === 'stopped' || target.status === 'completed') && !target.metrics?.forwardUrl
    && !isTunnelClosePending(target) && mem.activeCtrlRunId !== target.id && mem.activeRestartRunId !== target.id) {
    if (!stopSession) return respond(200, { ok: true, stopSession: false, released: false });
    if (!target.session) return respond(200, { ok: true, stopSession: true, released: false });
  }
  return { kind: 'proceed', target, stopSession };
}

export function evaluateRestartTarget(ctx: PluginContext, rawRunId: unknown, mem: RunnerOwnershipState): ControlTargetDecision {
  const parsed = parseOptionalTargetRunId(rawRunId);
  if (!parsed.ok) return { kind: 'respond', response: parsed.response };
  const explicitId = parsed.kind === 'explicit' ? parsed.runId : undefined;
  const found = explicitId ? lookupPluginComfyRun(ctx, explicitId) : undefined;
  if (explicitId && !found) return staleReject(404, explicitId, UNKNOWN_RUN_ID_ERROR);
  const recent = listPluginComfyRuns(ctx);
  const target = found ?? recent[0];
  if (!target) return respond(400, { ok: false, error: '当前没有可热重启的 ComfyUI 云端实例' });
  if (hasOtherActiveRun(target, recent, mem)) return staleReject(409, target.id, '当前已有其他活跃 ComfyUI 任务运行、部署或重启中，已拒绝旧任务热重启');
  if (hasNewerConflictingRun(target, recent)) return staleReject(409, target.id, '该端口或云端会话已被更新的 ComfyUI 任务接管，已拒绝旧任务热重启');
  if (mem.stoppingSyncLock) return respond(409, { ok: false, error: '当前正在停止 ComfyUI，请稍后重试' });
  if (mem.startingSyncLock) {
    return isActiveTarget(target, mem)
      ? respond(409, { ok: false, error: '当前有操作正在进行，请稍候' })
      : staleReject(409, target.id, '当前有新 ComfyUI 任务正在启动中，已拒绝旧任务热重启');
  }
  return { kind: 'proceed', target };
}

export function evaluateConfirmDriveTarget(
  ctx: PluginContext, rawRunId: unknown, activeCtrl: ComfyControl | null, mem: RunnerOwnershipState,
): ConfirmDriveDecision {
  const parsed = parseOptionalTargetRunId(rawRunId);
  if (!parsed.ok) return { kind: 'respond', response: parsed.response };
  if (parsed.kind === 'explicit') {
    const found = lookupPluginComfyRun(ctx, parsed.runId);
    if (!found) return staleReject(404, parsed.runId, UNKNOWN_RUN_ID_ERROR);
    if (activeCtrl && activeCtrl.runId !== parsed.runId) return staleReject(409, parsed.runId, '该 ComfyUI 任务并非当前活跃任务，未触发 Drive 授权确认');
    if (!activeCtrl?.confirmDriveAuth) {
      const recent = listPluginComfyRuns(ctx);
      if (hasOtherActiveRun(found, recent, mem) || hasNewerConflictingRun(found, recent)) {
        return staleReject(409, parsed.runId, '该 ComfyUI 任务已失效，当前未等待该任务的 Drive 授权');
      }
      return respond(400, { ok: false, runId: parsed.runId, error: '当前未等待 Drive 授权' });
    }
  } else if (!activeCtrl?.confirmDriveAuth) {
    return respond(400, { ok: false, error: '当前未等待 Drive 授权' });
  }
  return { kind: 'proceed', targetId: activeCtrl.runId, confirm: activeCtrl.confirmDriveAuth };
}
