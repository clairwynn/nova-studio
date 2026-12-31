import { pendingForSession, type ComputeOverview, type ComputeProvider, type ComputeSession, type RunRecord } from '@stelaxis/plugin-sdk';
import { DEFAULT_COMFY_PORT } from './portProbe.js';

export interface PendingAllocationSummary {
  id?: string;
  accountId?: string;
  idempotencyKey?: string;
  sessionName: string;
  hardware: string;
  endpoint: string | null;
  reason?: string;
  detail?: string;
  updatedAtMs?: number;
}

export interface LatestRetryableRunSummary {
  runId: string;
  status: 'failed' | 'stopped';
  providerId: string;
  idempotencyKey?: string;
  sessionName?: string;
  localPort: number;
  message?: string;
  pendingVerification: boolean;
  config: Record<string, unknown>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const optTrimmed = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

const PENDING_MSG_RE = /待核清|待核对|挂起开卡|pending_verification|结果不明|受理状态不明|未核清/i;
const PROTECTED_RELEASE_RE = /G4_AUTO_RELEASE_PROTECTED|G4ReleaseProtected|自动释放保护|待核清|禁止.*释放|protected/i;

export function isPendingVerificationMessage(message?: string): boolean {
  return Boolean(message && PENDING_MSG_RE.test(message));
}

export function classifyReleaseFailureStatus(err: unknown, message: string): 409 | 502 {
  if (isRecord(err)) {
    if (err.code === 'G4_AUTO_RELEASE_PROTECTED' || err.name === 'G4ReleaseProtectedError') return 409;
  }
  return PROTECTED_RELEASE_RE.test(message) ? 409 : 502;
}

function normalizePendingEntry(raw: unknown): PendingAllocationSummary | null {
  if (!isRecord(raw)) return null;
  const sessionName = optTrimmed(raw.sessionName) ?? optTrimmed(raw.endpoint) ?? optTrimmed(raw.id);
  const hardware = optTrimmed(raw.hardware) ?? 'GPU';
  if (!sessionName) return null;
  const endpoint = raw.endpoint === null ? null : optTrimmed(raw.endpoint) ?? null;
  return {
    id: optTrimmed(raw.id),
    accountId: optTrimmed(raw.accountId),
    idempotencyKey: optTrimmed(raw.idempotencyKey),
    sessionName,
    hardware,
    endpoint,
    reason: optTrimmed(raw.reason),
    detail: optTrimmed(raw.detail),
    updatedAtMs: typeof raw.updatedAtMs === 'number' && Number.isFinite(raw.updatedAtMs) ? raw.updatedAtMs : undefined,
  };
}

export async function readProviderPendingAllocations(
  provider: ComputeProvider,
  overview: ComputeOverview | null,
): Promise<PendingAllocationSummary[]> {
  const snapshot = overview?.pendingAllocations ?? [];
  const current = provider.listPendingAllocations ? await provider.listPendingAllocations() : [];
  if (!Array.isArray(snapshot) || !Array.isArray(current)) throw new Error('无法确认挂起开卡记录');
  const out = new Map<string, PendingAllocationSummary>();
  for (const item of [...snapshot, ...current]) {
    const parsed = normalizePendingEntry(item);
    if (!parsed) throw new Error('挂起开卡记录不完整');
    out.set(JSON.stringify([parsed.id, parsed.accountId, parsed.sessionName, parsed.endpoint, parsed.idempotencyKey]), parsed);
  }
  return [...out.values()];
}

export function findBlockingPendingAllocation(
  pending: readonly PendingAllocationSummary[],
  opts: { idempotencyKey?: string; reuseSession?: string },
): PendingAllocationSummary | null {
  const key = optTrimmed(opts.idempotencyKey);
  const reuse = optTrimmed(opts.reuseSession);
  for (const rec of pending) {
    if (key && rec.idempotencyKey === key) return rec;
    if (reuse && (rec.sessionName === reuse || (rec.endpoint !== null && rec.endpoint === reuse))) return rec;
  }
  return null;
}

export function findReusableOverviewSession(
  overview: ComputeOverview | null,
  reuseSession: string | undefined,
  pending: readonly PendingAllocationSummary[],
): ComputeSession | null {
  const target = optTrimmed(reuseSession);
  if (!target || !overview?.connected || !overview.canMutate || !overview.sessionsFresh) return null;
  const owner = optTrimmed(overview.activeAccountId);
  if (!owner || findBlockingPendingAllocation(pending, { reuseSession: target })) return null;
  const matches = overview.sessions.filter(s => s.accountId === owner && s.providerId === overview.providerId &&
    (s.name === target || s.id === target || s.endpoint === target));
  const session = matches[0];
  if (matches.length !== 1 || !session || !session.endpoint || !session.startedAt ||
      session.status !== 'running' || session.unmanaged || session.lockOwner ||
      (session.releaseHold && session.releaseHold !== 'reused') || pendingForSession(overview, session) ||
      findBlockingPendingAllocation(pending, { reuseSession: session.name }) ||
      findBlockingPendingAllocation(pending, { reuseSession: session.endpoint })) return null;
  return { ...session };
}

export function buildLatestRetryableRunSummary(
  latest: RunRecord | null | undefined,
  pending: readonly PendingAllocationSummary[],
): LatestRetryableRunSummary | null {
  if (!latest) return null;
  const retryable = latest.status === 'failed' || (latest.status === 'stopped' && Boolean(latest.session));
  if (!retryable) return null;
  const cfg = isRecord(latest.config) ? latest.config : {};
  const idempotencyKey = optTrimmed(cfg.idempotencyKey);
  const sessionName = latest.session?.name ?? optTrimmed(cfg.reuseSession);
  const matchedPending = Boolean(
    (idempotencyKey && pending.some((p) => p.idempotencyKey === idempotencyKey)) ||
      (sessionName && pending.some((p) => p.sessionName === sessionName || p.endpoint === sessionName)),
  );
  const localPort =
    typeof latest.metrics.localPort === 'number' && Number.isInteger(latest.metrics.localPort)
      ? latest.metrics.localPort
      : typeof cfg.localPort === 'number' && Number.isInteger(cfg.localPort)
        ? cfg.localPort
        : DEFAULT_COMFY_PORT;
  return {
    runId: latest.id,
    status: latest.status === 'failed' ? 'failed' : 'stopped',
    providerId: latest.providerId,
    idempotencyKey,
    sessionName,
    localPort,
    message: latest.metrics.message,
    pendingVerification: matchedPending || isPendingVerificationMessage(latest.metrics.message),
    config: { ...cfg },
  };
}
