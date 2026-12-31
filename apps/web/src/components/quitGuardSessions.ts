import type { ComputeSession } from '@stelaxis/plugin-sdk';
import type { AggregatedSessionsResponse, CoreHealthResponse, QuitGuardDeps, QuitGuardState } from './quitGuardCheck.js';

export type Settled<T> = { ok: true; value: T } | { ok: false; reason: unknown };

export const SESSIONS_PATH = '/api/core/compute/sessions?fresh=1';
export const HEALTH_PATH = '/api/core/health';
const CHECK_TIMEOUT_MS = 8_000;
const runningComputeSessionStatus: ComputeSession['status'] = 'running';
const computeSessionStatuses = new Set([runningComputeSessionStatus, 'starting', 'stopping', 'stopped']);
const knownHardware = new Set(['T4', 'L4', 'A100', 'H100', 'V5E1', 'V6E1', 'CPU']);

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isSession = (value: unknown): value is ComputeSession =>
  isRecord(value)
  && ['id', 'providerId', 'name', 'hardware'].every((key) => typeof value[key] === 'string' && (value[key] as string).trim().length > 0)
  && ['accountId', 'endpoint', 'startedAt', 'gpuName'].every((key) => value[key] === undefined || typeof value[key] === 'string')
  && ['unmanaged', 'reused'].every((key) => value[key] === undefined || typeof value[key] === 'boolean')
  && typeof value.status === 'string' && computeSessionStatuses.has(value.status);

export const isValidSessionsResponse = (v: unknown): v is AggregatedSessionsResponse =>
  isRecord(v) && Array.isArray(v.sessions) && v.sessions.every(isSession)
  && Array.isArray(v.errors)
  && v.errors.every((error: unknown) => isRecord(error) && typeof error.providerId === 'string' && typeof error.error === 'string');

export const settleFetch = async <T>(fetchJson: QuitGuardDeps['fetchJson'], path: string): Promise<Settled<T>> => {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error('本次核查超时，请重试')), CHECK_TIMEOUT_MS);
  try { return { ok: true, value: await fetchJson<T>(path, { signal: abort.signal }) }; }
  catch (reason) { return { ok: false, reason }; }
  finally { clearTimeout(timer); }
};

const exactString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.trim() === value;

export async function readParallelQuitChecks(deps: QuitGuardDeps):
  Promise<[Settled<AggregatedSessionsResponse>, Settled<CoreHealthResponse>]> {
  const [sessions, status] = await Promise.all([
    settleFetch<AggregatedSessionsResponse>(deps.fetchJson, SESSIONS_PATH + '&includeRuns=1'),
    settleFetch<CoreHealthResponse>(deps.fetchJson, HEALTH_PATH),
  ]);
  if (!sessions.ok || !isValidSessionsResponse(sessions.value) || !status.ok) return [sessions, status];
  const late = sessions.value.runsActive;
  if (typeof late !== 'number' || !Number.isSafeInteger(late) || late < 0) {
    return [sessions, { ok: false, reason: '会话刷新后的任务数未知' }];
  }
  const early = status.value?.runsActive;
  if (!Number.isSafeInteger(early) || early < 0) return [sessions, status];
  // Never silently quit if either snapshot observed an active job.
  return [sessions, { ok: true, value: { ...status.value, runsActive: Math.max(early, late) } }];
}

export function getQuitSessionProtection(session: ComputeSession): string | null {
  const hardware = `${session.hardware ?? ''} ${session.gpuName ?? ''}`;
  if (/(?:^|[^a-z0-9])(?:g4|rtx[\s_-]*pro[\s_-]*6000)(?:$|[^a-z0-9])/i.test(hardware)) return 'G4 保持连接';
  if (session.unmanaged || session.reused || session.releaseHold === 'reused') return '会话将保留';
  if (session.releaseHold === 'paused') return '训练已暂停，保留会话';
  if (session.releaseHold === 'unarchived') return '训练产物尚未归档';
  if (session.releaseHold === 'pending') return '会话身份待核实';
  if (session.lockOwner || session.releaseHold) return '任务正在使用此会话';
  const validStart = exactString(session.startedAt)
    && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(session.startedAt)
    && Number.isFinite(Date.parse(session.startedAt));
  if (!knownHardware.has(session.hardware.toUpperCase()) || !validStart
    || ![session.providerId, session.id, session.name, session.accountId, session.endpoint].every(exactString)) {
    return '会话身份待核实';
  }
  if (session.status !== runningComputeSessionStatus) return '会话状态待核实';
  return null;
}

const sessionIdentity = (session: ComputeSession): string =>
  JSON.stringify([
    session.providerId, session.id, session.accountId, session.endpoint, session.startedAt,
    session.name, session.hardware, session.gpuName, session.unmanaged === true, session.reused === true,
  ]);

export async function recheckQuitStopTargets(
  fetchJson: QuitGuardDeps['fetchJson'],
  current: QuitGuardState,
  acknowledged: readonly ComputeSession[],
): Promise<{
  targets: ComputeSession[] | null;
  state: QuitGuardState;
}> {
  const result = await settleFetch<AggregatedSessionsResponse>(fetchJson, SESSIONS_PATH);
  if (!result.ok || !isValidSessionsResponse(result.value)) {
    return { targets: null, state: { ...current, sessionsIncomplete: true, checkError: '无法重新核实云端会话，已暂停停卡' } };
  }

  const { sessions, errors, complete } = result.value;
  const released = new Set(acknowledged.map(sessionIdentity));
  const pending = sessions.filter((session) => !released.has(sessionIdentity(session)));
  const expected = current.billingSessions.map(sessionIdentity).filter((key) => !released.has(key));
  const found = new Map(pending.map((session) => [sessionIdentity(session), session]));
  const uniqueIds = new Set(sessions.map((session) => JSON.stringify([session.providerId, session.id])));
  const addresses = sessions.filter((session) => session.accountId && session.endpoint)
    .map((session) => JSON.stringify([session.providerId, session.accountId, session.endpoint]));
  const matched = uniqueIds.size === sessions.length
    && new Set(addresses).size === addresses.length
    && new Set(expected).size === expected.length
    && expected.length === pending.length
    && expected.every((key) => found.has(key));
  const state = { ...current, billingSessions: pending, providerErrors: errors, sessionsIncomplete: complete !== true };
  if (complete !== true || errors.length || !matched || pending.some(getQuitSessionProtection)) {
    return { targets: null, state: { ...state, checkError: '云端会话或核查状态已变化，已暂停停卡' } };
  }
  return { targets: expected.map((key) => found.get(key)!), state };
}
