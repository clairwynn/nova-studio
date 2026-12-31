import { pendingForSession, VALID_GPU_TIERS, type ComputeConfirmedRelease, type ComputeProvider, type ComputeSession } from '@stelaxis/plugin-sdk';

const PROVIDER_OVERVIEW_TIMEOUT_MS = 5_000;
const unavailable = '无法读取算力会话';
const timeout = '读取算力会话超时';
const incomplete = '算力会话未完整核实';
const knownHardware: ReadonlySet<string> = new Set(VALID_GPU_TIERS);
const g4 = /(?:^|[^a-z0-9])(?:g4|rtx[\s_-]*pro[\s_-]*6000)(?:$|[^a-z0-9])/i;

interface ReadResult {
  sessions: ComputeSession[];
  complete: boolean;
  activeAccountId?: string;
  canMutate?: boolean;
  error?: string;
  pendingOutsideList?: boolean;
}

async function readProvider(provider: ComputeProvider, bypassCache: boolean): Promise<ReadResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const failed = (error: string) => ({ sessions: [], complete: false, error });
  const elapsed = new Promise<ReadResult>((resolve) => {
    timer = setTimeout(() => resolve(failed(timeout)), PROVIDER_OVERVIEW_TIMEOUT_MS);
  });
  const overview = Promise.resolve().then(async (): Promise<ReadResult> => {
    try {
      const result = await provider.getOverview({ bypassCache });
      const extraPending = provider.listPendingAllocations?.();
      const mergedPending = [
        ...(result.pendingAllocations ?? []),
        ...(extraPending && extraPending !== result.pendingAllocations ? extraPending : []),
      ];
      const pendingView = mergedPending.length ? { ...result, pendingAllocations: mergedPending } : result;
      const sessions = result.sessions.map((session) => ({
        ...session,
        providerId: session.providerId || provider.id,
        ...(pendingForSession(pendingView, session) ? { releaseHold: 'pending' as const } : {}),
      }));
      const knownEmpty = result.connected === false && result.canMutate === false &&
        Array.isArray(result.accounts) && result.accounts.length === 0 && sessions.length === 0;
      // An unconfirmed allocation can precede its first listing. It must keep
      // quit checks open without invalidating an unrelated, verified release.
      const pendingOutsideList = mergedPending.some(item => !sessions.some(session =>
        session.providerId === provider.id && Boolean(item.accountId) && session.accountId === item.accountId &&
        (item.endpoint ? item.endpoint === session.endpoint : item.sessionName === session.name)));
      const complete = bypassCache && (result.connected === true || knownEmpty) && result.sessionsFresh === true && !result.error &&
        result.sessions.every((session) => session.providerId === provider.id);
      return {
        sessions, complete, pendingOutsideList, activeAccountId: result.activeAccountId, canMutate: result.canMutate,
        error: result.error ? unavailable : bypassCache && !complete ? incomplete : undefined,
      };
    } catch {
      return failed(unavailable);
    }
  });
  try {
    return await Promise.race([overview, elapsed]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function readComputeSessions(providers: ComputeProvider[], bypassCache: boolean) {
  const results = await Promise.all(providers.map((provider) => readProvider(provider, bypassCache)));
  const sessions = results.flatMap((result) => result.sessions);
  const errors = results.flatMap(({ error, pendingOutsideList }, index) => {
    const message = error ?? (pendingOutsideList ? '还有分配回执待核对，暂时无法确认全部会话' : undefined);
    return message ? [{ providerId: providers[index]!.id, error: message }] : [];
  });
  return { providersCount: providers.length, sessions, errors,
    complete: bypassCache && results.every((result) => result.complete && !result.pendingOutsideList) };
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

export function parseReleaseIdentity(raw: unknown, providerId: string, ignoreLockOwnerId?: string) {
  if (!raw || typeof raw !== 'object') return null;
  const session = raw as Partial<ComputeSession>;
  const ownLock = Boolean(ignoreLockOwnerId && session.lockOwner?.ownerRunId === ignoreLockOwnerId);
  const ownBusy = ownLock && session.releaseHold === 'busy';
  if ((session.releaseHold && !ownBusy) || (session.lockOwner && !ownLock) || session.providerId !== providerId || !nonEmpty(session.id) || !nonEmpty(session.name) ||
      !nonEmpty(session.accountId) || !nonEmpty(session.endpoint) || !nonEmpty(session.startedAt) ||
      !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/i.test(session.startedAt) ||
      !nonEmpty(session.hardware) || session.status !== 'running' ||
      (session.unmanaged !== undefined && session.unmanaged !== false) ||
      (session.reused !== undefined && session.reused !== false)) return null;
  const startedAt = Date.parse(session.startedAt);
  const hardware = session.hardware.toUpperCase();
  if (session.gpuName !== undefined && typeof session.gpuName !== 'string') return null;
  const gpuName = session.gpuName?.trim().toUpperCase() ?? '';
  if (!Number.isFinite(startedAt) || !knownHardware.has(hardware) || g4.test(hardware + ' ' + gpuName)) return null;
  return { id: session.id, name: session.name, accountId: session.accountId, endpoint: session.endpoint, startedAt, hardware, gpuName };
}

export async function confirmReleaseTarget(
  provider: ComputeProvider,
  submitted: unknown,
  ignoreLockOwnerId?: string,
): Promise<Pick<ComputeConfirmedRelease, 'session' | 'expectedActiveAccountId'> | null> {
  const expected = parseReleaseIdentity(submitted, provider.id);
  if (!expected) return null;
  const result = await readProvider(provider, true);
  if (!result.complete || result.canMutate !== true) return null;
  const candidates = result.sessions.filter((session) =>
    session.providerId === provider.id && (session.id === expected.id || session.name === expected.name ||
      session.endpoint === expected.endpoint));
  if (candidates.length !== 1) return null;
  const actual = parseReleaseIdentity(candidates[0], provider.id, ignoreLockOwnerId);
  if (!actual || Object.keys(expected).some((key) => actual[key as keyof typeof actual] !== expected[key as keyof typeof expected])) return null;
  const base = { ...candidates[0]! };
  if (ignoreLockOwnerId && base.lockOwner?.ownerRunId === ignoreLockOwnerId) {
    delete base.lockOwner;
    if (base.releaseHold === 'busy') delete base.releaseHold;
  }
  return {
    session: {
      ...base, accountId: actual.accountId, endpoint: actual.endpoint,
      startedAt: new Date(actual.startedAt).toISOString(),
    },
    expectedActiveAccountId: result.activeAccountId,
  };
}
