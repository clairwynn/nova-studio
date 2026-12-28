import type { GpuTier, PluginClientHost, RunRecord } from '@stelaxis/plugin-sdk';
import type { DeliverySelection } from '../comfySelectionTypes.js';
import {
  isActiveComfyStatus,
  makeIdempotencyKey,
  type ComfyCustomNodeSpec,
  type ComfyLaunchPayload,
  type ComfyPreset,
  type RestartComfyResponse,
  type StopComfyResponse,
} from './comfyTypes.js';

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;

export function normalizeOptionalRunId(runId: unknown): string | undefined {
  if (typeof runId !== 'string') return undefined;
  const trimmed = runId.trim();
  if (!trimmed || trimmed !== runId || CONTROL_CHAR_RE.test(trimmed)) return undefined;
  return trimmed;
}

export async function startComfyRun(host: PluginClientHost, pluginId: string, payload: ComfyLaunchPayload): Promise<RunRecord> {
  const idempotencyKey = payload.idempotencyKey?.trim() || makeIdempotencyKey();
  const res = await host.fetchJson<{ run: RunRecord }>(`/api/plugins/${pluginId}/start`, {
    method: 'POST',
    body: JSON.stringify({ ...payload, idempotencyKey }),
  });
  return res.run;
}

export async function fetchLatestComfyRun(host: PluginClientHost, pluginId: string): Promise<RunRecord | null> {
  const res = await host.fetchJson<{ runs: RunRecord[] }>(
    `/api/core/runs?kind=comfyui&pluginId=${encodeURIComponent(pluginId)}&limit=1`,
  );
  return res.runs[0] ?? null;
}

export async function saveComfyPreset(
  host: PluginClientHost,
  pluginId: string,
  input: { id: string; name: string; hardware: GpuTier; customNodes: ComfyCustomNodeSpec[] },
): Promise<{ preset: ComfyPreset; presets: ComfyPreset[] }> {
  return host.fetchJson<{ preset: ComfyPreset; presets: ComfyPreset[] }>(`/api/plugins/${pluginId}/presets`, {
    method: 'POST',
    body: JSON.stringify({ id: input.id, name: input.name, description: '', recommendedHardware: input.hardware, customNodes: input.customNodes }),
  });
}

export async function deleteComfyPreset(host: PluginClientHost, pluginId: string, id: string): Promise<ComfyPreset[]> {
  const res = await host.fetchJson<{ presets: ComfyPreset[] }>(
    `/api/plugins/${pluginId}/presets/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
  return res.presets ?? [];
}

export async function syncComfyLoras(
  host: PluginClientHost,
  pluginId: string,
  runId: string | undefined,
  loraPaths: string[],
  deliveries: DeliverySelection[] = [],
): Promise<number> {
  const validRunId = normalizeOptionalRunId(runId);
  const body = {
    ...(validRunId ? { runId: validRunId } : {}), loras: loraPaths,
    ...(deliveries.length === 1 ? { deliverySelection: deliveries[0] } : deliveries.length ? { deliverySelections: deliveries } : {}),
  };
  const res = await host.fetchJson<{ syncedCount: number }>(`/api/plugins/${pluginId}/sync-lora`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return res.syncedCount;
}

export async function restartComfyService(host: PluginClientHost, pluginId: string, runId?: string): Promise<RestartComfyResponse> {
  const validRunId = normalizeOptionalRunId(runId);
  const body = validRunId ? { runId: validRunId } : {};
  return host.fetchJson<RestartComfyResponse>(`/api/plugins/${pluginId}/restart-service`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function stopComfyRun(
  host: PluginClientHost,
  pluginId: string,
  runId: string | undefined,
  stopSession: boolean,
): Promise<StopComfyResponse> {
  const validRunId = normalizeOptionalRunId(runId);
  const body = validRunId ? { runId: validRunId, stopSession } : { stopSession };
  return host.fetchJson<StopComfyResponse>(`/api/plugins/${pluginId}/stop`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function confirmComfyDrive(host: PluginClientHost, pluginId: string, runId: string | undefined): Promise<void> {
  const validRunId = normalizeOptionalRunId(runId);
  const body = validRunId ? { runId: validRunId } : {};
  await host.fetchJson(`/api/plugins/${pluginId}/confirm-drive`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function launchComfyDesktop(host: PluginClientHost, pluginId: string): Promise<void> {
  await host.fetchJson(`/api/plugins/${pluginId}/launch-desktop`, { method: 'POST', body: '{}' });
}

export interface ControlErrorInfo<T> {
  status?: number;
  payload: Partial<T> | null;
  message: string;
}

export interface ControlOutcomeFeedback {
  ok: boolean;
  title: string;
  detail?: string;
  stale?: boolean;
  preserveReady?: boolean;
}

export interface ControlFeedbackErrInfo {
  status?: number;
  message?: string;
  crossTask?: boolean;
  tunnelClosePending?: boolean;
}

export const STALE_RUN_FEEDBACK_TITLE = '该操作对应的旧任务已失效，不影响当前运行中的任务';

const CROSS_TASK_STALE_RE =
  /旧任务|已失效|已被新任务|已被其他任务|被其他任务|被新任务|非当前|归属|已被取代|正被.*占用|端口.*占用|会话.*占用|云卡.*占用|复用.*运行|不存在|找不到/;

const INVALID_TARGET_RE =
  /无效的任务编号|无效.*runId|非法.*runId|目标.*无效|目标.*失效|runId.*无效|runId.*非法|未影响当前运行中的任务/i;

export function isInvalidOrStaleControlError(
  payload: { stale?: boolean; invalidTarget?: boolean } | null | undefined,
  status?: number,
  message?: string,
): boolean {
  const raw = message?.trim() || '';
  return Boolean(
    payload?.stale === true ||
    payload?.invalidTarget === true ||
    status === 404 ||
    (status === 400 && (INVALID_TARGET_RE.test(raw) || CROSS_TASK_STALE_RE.test(raw))) ||
    (status === 409 && CROSS_TASK_STALE_RE.test(raw)),
  );
}

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function shouldAcceptRunSnapshot(
  cur: RunRecord | null,
  incoming: RunRecord,
  supersededIds: ReadonlySet<string>,
): boolean {
  if (supersededIds.has(incoming.id)) return false;
  if (!cur) return true;
  if (cur.id === incoming.id) {
    return !(
      typeof incoming.updatedAt === 'number' &&
      typeof cur.updatedAt === 'number' &&
      incoming.updatedAt < cur.updatedAt
    );
  }
  if (incoming.startedAt < cur.startedAt) return false;
  if (incoming.startedAt > cur.startedAt) return true;
  const curActive = isActiveComfyStatus(cur.status);
  const nextActive = isActiveComfyStatus(incoming.status);
  if (curActive && !nextActive) return false;
  if (
    typeof incoming.updatedAt === 'number' &&
    typeof cur.updatedAt === 'number' &&
    incoming.updatedAt < cur.updatedAt &&
    (curActive || !nextActive)
  ) {
    return false;
  }
  return true;
}

export function isCrossTaskControlResponse(
  targetRunId: string | undefined,
  activeRunId: string | undefined,
  payloadRunId?: string,
): boolean {
  if (!activeRunId) return false;
  if (targetRunId && targetRunId !== activeRunId) return true;
  if (payloadRunId && payloadRunId !== activeRunId) return true;
  return false;
}

export function extractControlError<T extends { error?: string }>(err: unknown): ControlErrorInfo<T> {
  let status: number | undefined;
  let payload: Partial<T> | null = null;
  if (isPlainRecord(err)) {
    if (typeof err.status === 'number') status = err.status;
    const raw = isPlainRecord(err.payload)
      ? err.payload
      : isPlainRecord(err.body)
        ? err.body
        : isPlainRecord(err.data)
          ? err.data
          : null;
    if (raw) payload = raw as Partial<T>;
  }
  const payloadErr = payload && typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim() : '';
  const fallback = err instanceof Error ? err.message : String(err);
  return { status, payload, message: payloadErr || fallback };
}

export function resolveStopFeedback(
  stopSession: boolean,
  res: Partial<StopComfyResponse> | null | undefined,
  errInfo?: ControlFeedbackErrInfo,
): ControlOutcomeFeedback {
  const hasErr = Boolean(
    (errInfo?.status !== undefined && errInfo.status >= 400) || errInfo?.message || errInfo?.crossTask,
  );
  if (!hasErr && res && res.ok === true && res.tunnelClosed !== false && !res.stale && !res.invalidTarget) {
    if (errInfo?.tunnelClosePending) return { ok: true, title: '已关闭本地隧道（云卡此前已释放）' };
    if (!stopSession || res.released === true) {
      return { ok: true, title: stopSession ? '已关闭并停卡' : '已关闭隧道并保留云卡' };
    }
  }
  const p = res ?? null;
  const rawErr = (typeof p?.error === 'string' && p.error.trim() ? p.error.trim() : '') || (errInfo?.message?.trim() || '');
  const alreadyReleased = p?.sessionPreserved === false || Boolean(errInfo?.tunnelClosePending);
  const sessionHint = p?.sessionName && !alreadyReleased && p.released !== true ? `云端会话 ${p.sessionName} 已保留` : undefined;
  const detail = rawErr || sessionHint;
  const hasPartialMutation = p?.released === false || p?.tunnelClosed === false || p?.sessionPreserved === true;
  const isStaleOrCrossTask =
    p?.stale === true ||
    p?.invalidTarget === true ||
    Boolean(errInfo?.crossTask) ||
    errInfo?.status === 404 ||
    (!hasPartialMutation && errInfo?.status === 400 && (INVALID_TARGET_RE.test(rawErr) || CROSS_TASK_STALE_RE.test(rawErr))) ||
    (!hasPartialMutation && errInfo?.status === 409 && CROSS_TASK_STALE_RE.test(rawErr));
  if (isStaleOrCrossTask) return { ok: false, stale: true, preserveReady: true, title: STALE_RUN_FEEDBACK_TITLE, detail };
  const isConflict =
    (errInfo?.status === 409 && !hasPartialMutation) ||
    (!p && /操作冲突|正在停止|正在进行|请稍[候后]/.test(rawErr));
  if (isConflict) return { ok: false, preserveReady: true, title: '操作冲突，暂未停止（请稍候重试）', detail };
  if (p?.tunnelClosed === false) {
    if (p.released === true) return { ok: false, title: '云卡已释放，但本地隧道关闭失败', detail };
    if (alreadyReleased) return { ok: false, title: '本地隧道关闭失败（云卡此前已释放，可继续重试关闭隧道）', detail };
    if (stopSession) {
      const tunnelDetail = detail && /隧道/.test(detail)
        ? detail
        : detail ? `本地隧道关闭失败：${detail}` : '本地隧道关闭失败，会话已保留，可重试停止或热重启恢复';
      return { ok: false, title: '云卡未释放（会话已保留，可核对或恢复）', detail: tunnelDetail };
    }
    return { ok: false, title: '关闭本地隧道失败（云卡已保留，可重试停止或热重启恢复）', detail };
  }
  if (alreadyReleased && p?.released !== true) {
    return { ok: false, title: '本地隧道关闭失败（云卡此前已释放，可继续重试关闭隧道）', detail };
  }
  if (stopSession) {
    if (!p && rawErr && /已释放/.test(rawErr) && /隧道/.test(rawErr)) {
      return { ok: false, title: '云卡已释放，但本地隧道关闭失败', detail };
    }
    return { ok: false, title: '云卡未释放（会话已保留，可核对或恢复）', detail };
  }
  return { ok: false, title: '关闭本地隧道失败（云卡已保留，可重试停止或热重启恢复）', detail };
}

export function resolveRestartFeedback(
  res: Partial<RestartComfyResponse> | null | undefined,
  errInfo?: ControlFeedbackErrInfo,
): ControlOutcomeFeedback {
  const hasErr = Boolean(
    (errInfo?.status !== undefined && errInfo.status >= 400) || errInfo?.message || errInfo?.crossTask,
  );
  if (!hasErr && res && res.ok === true && !res.stale && !res.invalidTarget) return { ok: true, title: 'ComfyUI 已热重启' };
  const p = res ?? null;
  const rawErr = (typeof p?.error === 'string' && p.error.trim() ? p.error.trim() : '') || (errInfo?.message?.trim() || '');
  const detail = rawErr || (p?.sessionName ? `云端会话 ${p.sessionName} 已保留` : undefined);
  const isStoppedPreempt = !errInfo?.crossTask && /已被停止取代|过期热重启/.test(rawErr);
  if (isStoppedPreempt) {
    return { ok: false, stale: true, preserveReady: true, title: '热重启已取消（已被停止取代，可按需重试）', detail };
  }
  const isStaleOrCrossTask =
    p?.stale === true ||
    p?.invalidTarget === true ||
    Boolean(errInfo?.crossTask) ||
    errInfo?.status === 404 ||
    (errInfo?.status === 400 && (INVALID_TARGET_RE.test(rawErr) || CROSS_TASK_STALE_RE.test(rawErr))) ||
    (errInfo?.status === 409 && CROSS_TASK_STALE_RE.test(rawErr));
  if (isStaleOrCrossTask) return { ok: false, stale: true, preserveReady: true, title: STALE_RUN_FEEDBACK_TITLE, detail };
  if (errInfo?.status === 409 || /操作冲突|正在进行|正在停止|请稍[候后]/.test(rawErr)) {
    return { ok: false, preserveReady: true, title: '热重启操作冲突（请稍候重试）', detail };
  }
  return { ok: false, title: '热重启失败（云卡已保留）', detail };
}
