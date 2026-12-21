import type { ComputeSession } from '@nova/plugin-sdk';

export interface AggregatedSessionsResponse {
  providersCount?: number;
  sessions: ComputeSession[];
  errors: { providerId: string; error: string }[];
}

export interface CoreHealthResponse {
  ok: boolean;
  name?: string;
  version?: string;
  uptimeSec?: number;
  pluginsTotal?: number;
  pluginsActive?: number;
  runsActive: number;
}

export interface QuitGuardState {
  billingSessions: ComputeSession[];
  providerErrors: { providerId: string; error: string }[];
  activeRunsCount: number | null;
  checkError: string | null;
}

export interface QuitGuardDeps {
  fetchJson: <T>(path: string) => Promise<T>;
  confirmQuit: () => Promise<void>;
}

export interface QuitGuardResult {
  action: 'quit' | 'prompt';
  state: QuitGuardState;
}

export interface QuitGuardControllerDeps extends QuitGuardDeps {
  onDesktopQuitRequested: (handler: () => void) => Promise<() => void>;
  onCheckStart?: () => void;
  onPrompt: (state: QuitGuardState) => void;
  onClose?: () => void;
  onConfirmStart?: () => void;
  onConfirmEnd?: (confirmed: boolean) => void;
}

export interface QuitGuardController {
  mount: () => () => void;
  checkBeforeQuit: () => Promise<QuitGuardResult | null>;
  cancelQuit: () => void;
  cancelPendingCheck: () => void;
  confirmExplicitQuit: () => Promise<void>;
  isChecking: () => boolean;
  isConfirming: () => boolean;
  isConfirmed: () => boolean;
  getPromptEpoch: () => number | null;
  isActionable: (expectedEpoch?: number) => boolean;
  getLatestPromptState: (expectedEpoch?: number) => QuitGuardState | null;
  syncRemainingBillingSessions: (expectedEpoch: number, remaining: ComputeSession[]) => boolean;
}

type Settled<T> = { ok: true; value: T } | { ok: false; reason: unknown };

const SESSIONS_PATH = '/api/core/compute/sessions?fresh=1';
const HEALTH_PATH = '/api/core/health';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isValidSessionsResponse = (v: unknown): v is AggregatedSessionsResponse =>
  isRecord(v) && Array.isArray(v.sessions) && Array.isArray(v.errors);

const isValidHealthResponse = (v: unknown): v is CoreHealthResponse =>
  isRecord(v) && v.ok === true && typeof v.runsActive === 'number' && Number.isSafeInteger(v.runsActive) && v.runsActive >= 0;

const toErrorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const cloneState = (s: QuitGuardState): QuitGuardState => ({
  billingSessions: s.billingSessions.map((item) => ({ ...item })),
  providerErrors: s.providerErrors.map((item) => ({ ...item })),
  activeRunsCount: s.activeRunsCount,
  checkError: s.checkError,
});

const settleFetch = async <T>(deps: QuitGuardDeps, path: string): Promise<Settled<T>> => {
  try { return { ok: true, value: await deps.fetchJson<T>(path) }; }
  catch (reason) { return { ok: false, reason }; }
};

function buildQuitGuardState(
  sessionsRes: Settled<AggregatedSessionsResponse>,
  healthRes: Settled<CoreHealthResponse>,
): QuitGuardState {
  let billingSessions: ComputeSession[] = [];
  let providerErrors: { providerId: string; error: string }[] = [];
  let activeRunsCount: number | null = null;
  const errors: string[] = [];

  if (!sessionsRes.ok) errors.push(`云端算力会话核查失败：${toErrorMessage(sessionsRes.reason)}`);
  else if (isValidSessionsResponse(sessionsRes.value)) {
    billingSessions = sessionsRes.value.sessions;
    providerErrors = sessionsRes.value.errors;
  } else errors.push('云端算力会话响应格式异常');

  if (!healthRes.ok) errors.push(`活跃任务状态核查失败：${toErrorMessage(healthRes.reason)}`);
  else if (isValidHealthResponse(healthRes.value)) activeRunsCount = healthRes.value.runsActive;
  else errors.push('活跃任务状态响应异常或未知');

  return { billingSessions, providerErrors, activeRunsCount, checkError: errors.length > 0 ? errors.join('；') : null };
}

const isIdleSafeState = (s: QuitGuardState): boolean =>
  s.checkError === null && s.billingSessions.length === 0 && s.providerErrors.length === 0 && s.activeRunsCount === 0;

export async function runQuitGuardCheck(deps: QuitGuardDeps): Promise<QuitGuardResult> {
  const sessionsRes = await settleFetch<AggregatedSessionsResponse>(deps, SESSIONS_PATH);
  const healthRes = await settleFetch<CoreHealthResponse>(deps, HEALTH_PATH);
  const state = buildQuitGuardState(sessionsRes, healthRes);
  if (isIdleSafeState(state)) {
    await deps.confirmQuit();
    return { action: 'quit', state };
  }
  return { action: 'prompt', state };
}

export function createQuitGuardController(deps: QuitGuardControllerDeps): QuitGuardController {
  let requestSeq = 0;
  let lifeEpoch = 0;
  let mountSeq = 0;
  let promptEpochSeq = 0;
  let activeRequestId: number | null = null;
  let validPromptEpoch: number | null = null;
  let latestPromptState: QuitGuardState | null = null;
  let hasMounted = false;
  let mounted = false;
  let confirming = false;
  let confirmed = false;

  const clearPromptState = (): void => {
    latestPromptState = null;
    validPromptEpoch = null;
  };

  const isActionable = (expectedEpoch?: number): boolean =>
    !(hasMounted && !mounted) &&
    activeRequestId === null &&
    !confirming &&
    !confirmed &&
    latestPromptState !== null &&
    validPromptEpoch !== null &&
    (expectedEpoch === undefined || validPromptEpoch === expectedEpoch);

  const canCommitError = (myLifeEpoch: number): boolean =>
    lifeEpoch === myLifeEpoch && !(hasMounted && !mounted) && !confirming && !confirmed && activeRequestId === null;

  const commitPrompt = (state: QuitGuardState): QuitGuardState => {
    const snapshot = cloneState(state);
    validPromptEpoch = ++promptEpochSeq;
    latestPromptState = snapshot;
    deps.onPrompt(cloneState(snapshot));
    return cloneState(snapshot);
  };

  const runConfirm = async (
    myLifeEpoch: number,
    callClose: boolean,
    errRunsCount: number | null,
  ): Promise<{ ok: true } | { ok: false; err: unknown; errState: QuitGuardState | null }> => {
    confirming = true;
    activeRequestId = null;
    clearPromptState();
    let didConfirm = false;
    let confirmErr: unknown;
    let failed = false;
    try {
      deps.onConfirmStart?.();
      if (callClose) deps.onClose?.();
      await deps.confirmQuit();
      confirmed = true;
      didConfirm = true;
    } catch (err) {
      confirmErr = err;
      failed = true;
    } finally {
      confirming = false;
    }
    deps.onConfirmEnd?.(didConfirm);
    if (!failed) return { ok: true };
    const errState = canCommitError(myLifeEpoch)
      ? commitPrompt({
          billingSessions: [],
          providerErrors: [],
          activeRunsCount: errRunsCount,
          checkError: `退出确认失败：${toErrorMessage(confirmErr)}`,
        })
      : null;
    return { ok: false, err: confirmErr, errState };
  };

  const cancelPendingCheck = (): void => {
    lifeEpoch += 1;
    activeRequestId = null;
    clearPromptState();
  };

  const cancelQuit = (): void => {
    cancelPendingCheck();
    deps.onClose?.();
  };

  const checkBeforeQuit = async (): Promise<QuitGuardResult | null> => {
    if ((hasMounted && !mounted) || activeRequestId !== null || confirming || confirmed) return null;
    const reqId = ++requestSeq;
    const myLifeEpoch = lifeEpoch;
    activeRequestId = reqId;
    clearPromptState();
    const isCurrent = (): boolean => activeRequestId === reqId && lifeEpoch === myLifeEpoch && !confirming && !confirmed;

    try {
      deps.onCheckStart?.();
      if (!isCurrent()) return null;
      const sessionsRes = await settleFetch<AggregatedSessionsResponse>(deps, SESSIONS_PATH);
      if (!isCurrent()) return null;
      const healthRes = await settleFetch<CoreHealthResponse>(deps, HEALTH_PATH);
      if (!isCurrent()) return null;

      const state = buildQuitGuardState(sessionsRes, healthRes);
      if (isIdleSafeState(state)) {
        if (!isCurrent()) return null;
        const res = await runConfirm(myLifeEpoch, false, state.activeRunsCount);
        if (res.ok) return { action: 'quit', state };
        return res.errState ? { action: 'prompt', state: res.errState } : null;
      }

      if (!isCurrent()) return null;
      activeRequestId = null;
      return { action: 'prompt', state: commitPrompt(state) };
    } finally {
      if (activeRequestId === reqId) activeRequestId = null;
    }
  };

  const mount = (): (() => void) => {
    const myMount = ++mountSeq;
    lifeEpoch += 1;
    activeRequestId = null;
    clearPromptState();
    hasMounted = true;
    mounted = true;
    let disposed = false;
    let cleanup: (() => void) | null = null;

    void deps
      .onDesktopQuitRequested(() => { if (!disposed && myMount === mountSeq) void checkBeforeQuit(); })
      .then((unlisten) => { if (disposed || myMount !== mountSeq) unlisten(); else cleanup = unlisten; })
      .catch(() => {});

    return () => {
      if (disposed) return;
      disposed = true;
      if (myMount === mountSeq) {
        lifeEpoch += 1;
        mounted = false;
        activeRequestId = null;
        clearPromptState();
      }
      const fn = cleanup;
      cleanup = null;
      fn?.();
    };
  };

  const confirmExplicitQuit = async (): Promise<void> => {
    if ((hasMounted && !mounted) || confirming || confirmed) return;
    const res = await runConfirm(++lifeEpoch, true, null);
    if (!res.ok) throw res.err;
  };

  const getPromptEpoch = (): number | null => (isActionable() ? validPromptEpoch : null);
  const getLatestPromptState = (expectedEpoch?: number): QuitGuardState | null =>
    isActionable(expectedEpoch) && latestPromptState !== null ? cloneState(latestPromptState) : null;
  const syncRemainingBillingSessions = (expectedEpoch: number, remaining: ComputeSession[]): boolean => {
    if (!isActionable(expectedEpoch) || latestPromptState === null) return false;
    latestPromptState = { ...latestPromptState, billingSessions: remaining.map((item) => ({ ...item })) };
    return true;
  };

  return {
    mount, checkBeforeQuit, cancelQuit, cancelPendingCheck, confirmExplicitQuit,
    isChecking: () => activeRequestId !== null,
    isConfirming: () => confirming,
    isConfirmed: () => confirmed,
    getPromptEpoch, isActionable, getLatestPromptState, syncRemainingBillingSessions,
  };
}
