import type { GpuTier } from '@stelaxis/plugin-sdk';
import type { ManagedSessionRecord } from './ledger.js';

export const PENDING_SENTINEL_PREFIX = 'pending:';

export type PendingAllocationReason =
  | 'unknown_outcome'
  | 'unverified_ownership'
  | 'g4_probe_pending'
  | 'g4_probe_failed'
  | 'g4_post_alloc_aborted';

export interface PendingAllocationRecord {
  id: string;
  accountId: string;
  idempotencyKey?: string;
  sessionName: string;
  hardware: GpuTier;
  endpoint: string | null;
  endpointStatus: 'known' | 'unknown';
  status: 'pending_verification';
  reason: PendingAllocationReason;
  detail: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface RecordPendingAllocationInput {
  accountId: string;
  idempotencyKey?: string;
  sessionName: string;
  hardware: GpuTier;
  endpoint?: string | null;
  reason: PendingAllocationReason;
  detail: string;
  nowMs?: number;
}

export interface PendingAllocationQuery {
  id?: string;
  idempotencyKey?: string;
  accountId?: string;
  sessionName?: string;
  endpoint?: string;
}

export interface RecordPendingOptions {
  /** Skips fallback upsertManaged on minimal mock ledgers (used only for transient pre-probe checkpoints). */
  skipMockManagedWrite?: boolean;
}

export interface PendingLedgerLike {
  listManaged: () => ManagedSessionRecord[];
  upsertManaged: (rec: ManagedSessionRecord) => void;
  listPendingAllocations?: () => PendingAllocationRecord[];
  findPendingAllocation?: (query: PendingAllocationQuery) => PendingAllocationRecord | null;
  upsertPendingAllocation?: (rec: PendingAllocationRecord) => void;
  clearPendingAllocation?: (query: PendingAllocationQuery) => boolean;
}

interface NativePendingLedger extends PendingLedgerLike {
  listPendingAllocations: () => PendingAllocationRecord[];
  upsertPendingAllocation: (rec: PendingAllocationRecord) => void;
  clearPendingAllocation: (query: PendingAllocationQuery) => boolean;
}

interface MockPendingState {
  records: Map<string, PendingAllocationRecord>;
  clearedIds: Set<string>;
}

const mockStates = new WeakMap<object, MockPendingState>();

function normalizeText(value?: string | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function getMockState(ledger: PendingLedgerLike): MockPendingState {
  let state = mockStates.get(ledger);
  if (!state) {
    state = { records: new Map(), clearedIds: new Set() };
    mockStates.set(ledger, state);
  }
  return state;
}

export function clonePendingAllocationRecord(rec: PendingAllocationRecord): PendingAllocationRecord {
  return { ...rec };
}

export function hasNativePendingStore(ledger: PendingLedgerLike): ledger is NativePendingLedger {
  return (
    typeof ledger.listPendingAllocations === 'function' &&
    typeof ledger.upsertPendingAllocation === 'function' &&
    typeof ledger.clearPendingAllocation === 'function'
  );
}

export function isPendingManagedSentinel(
  rec: Pick<ManagedSessionRecord, 'endpoint' | 'pendingAllocation'> | null | undefined,
): boolean {
  if (!rec) return false;
  return Boolean(rec.pendingAllocation) || rec.endpoint.startsWith(PENDING_SENTINEL_PREFIX);
}

export function buildPendingAllocationId(input: {
  accountId: string;
  idempotencyKey?: string;
  sessionName: string;
  endpoint?: string | null;
}): string {
  const key = normalizeText(input.idempotencyKey);
  if (key) return `key:${key}`;
  const ep = normalizeText(input.endpoint);
  if (ep) return `ep:${input.accountId}:${ep}`;
  const name = normalizeText(input.sessionName);
  if (name) return `sess:${input.accountId}:${name}`;
  return `acc:${input.accountId}`;
}

export function isSamePendingAllocation(
  existing: Pick<PendingAllocationRecord, 'id' | 'accountId' | 'idempotencyKey' | 'sessionName' | 'endpoint'>,
  candidate: Pick<PendingAllocationRecord, 'id' | 'accountId' | 'idempotencyKey' | 'sessionName' | 'endpoint'>,
): boolean {
  if (existing.id === candidate.id) return true;
  if (candidate.idempotencyKey && existing.idempotencyKey === candidate.idempotencyKey) return true;
  if (existing.accountId !== candidate.accountId) return false;
  if (candidate.endpoint && existing.endpoint === candidate.endpoint) return true;
  if (existing.sessionName !== candidate.sessionName) return false;
  const epCompatible = existing.endpoint === null || candidate.endpoint === null || existing.endpoint === candidate.endpoint;
  const keyCompatible = !existing.idempotencyKey || !candidate.idempotencyKey || existing.idempotencyKey === candidate.idempotencyKey;
  return epCompatible && keyCompatible;
}

export function matchesPendingAllocationQuery(
  rec: PendingAllocationRecord,
  query: PendingAllocationQuery,
): boolean {
  const id = normalizeText(query.id);
  if (id && rec.id === id) return true;
  const key = normalizeText(query.idempotencyKey);
  if (key && rec.idempotencyKey === key) return true;
  const ep = normalizeText(query.endpoint);
  if (ep && rec.endpoint === ep && (!query.accountId || rec.accountId === query.accountId)) return true;
  const sn = normalizeText(query.sessionName);
  if (sn && query.accountId && rec.accountId === query.accountId && rec.sessionName === sn) return true;
  return false;
}

export function findPendingAllocationInList(
  records: readonly PendingAllocationRecord[],
  query: PendingAllocationQuery,
): PendingAllocationRecord | null {
  const id = normalizeText(query.id);
  if (id) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      if (records[i]!.id === id) return clonePendingAllocationRecord(records[i]!);
    }
  }
  const key = normalizeText(query.idempotencyKey);
  if (key) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      if (records[i]!.idempotencyKey === key) return clonePendingAllocationRecord(records[i]!);
    }
  }
  const ep = normalizeText(query.endpoint);
  if (ep) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const r = records[i]!;
      if (r.endpoint === ep && (!query.accountId || r.accountId === query.accountId)) {
        return clonePendingAllocationRecord(r);
      }
    }
  }
  const sn = normalizeText(query.sessionName);
  if (sn && query.accountId) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const r = records[i]!;
      if (r.accountId === query.accountId && r.sessionName === sn) return clonePendingAllocationRecord(r);
    }
  }
  return null;
}

function toPendingManagedSentinel(rec: PendingAllocationRecord): ManagedSessionRecord {
  return {
    name: rec.sessionName,
    accountId: rec.accountId,
    endpoint: rec.endpoint ?? `${PENDING_SENTINEL_PREFIX}${rec.id}`,
    hardware: rec.hardware,
    highMem: false,
    startedAtMs: rec.createdAtMs,
    policy: { maxRuntimeSec: null, idleTimeoutSec: null, maxSpendCu: null, minBalanceCu: null, winddownGraceSec: 300 },
    autoStopAtMs: null,
    watchdogArmed: false,
    driveMounted: false,
    estimatedSpendCu: 0,
    lastSpendTickMs: rec.updatedAtMs,
    guardWarnings: [`待核清挂起（${rec.reason}）：${rec.detail}`],
    idempotencyKey: rec.idempotencyKey,
    pendingAllocation: clonePendingAllocationRecord(rec),
  };
}

export function listPendingAllocations(ledger: PendingLedgerLike): PendingAllocationRecord[] {
  if (hasNativePendingStore(ledger)) return ledger.listPendingAllocations();
  const state = mockStates.get(ledger);
  const merged = new Map<string, PendingAllocationRecord>();
  for (const m of ledger.listManaged()) {
    if (m.pendingAllocation && !state?.clearedIds.has(m.pendingAllocation.id)) {
      merged.set(m.pendingAllocation.id, clonePendingAllocationRecord(m.pendingAllocation));
    }
  }
  if (state) {
    for (const [id, rec] of state.records) merged.set(id, clonePendingAllocationRecord(rec));
  }
  return Array.from(merged.values());
}

export function findPendingAllocation(
  ledger: PendingLedgerLike,
  query: PendingAllocationQuery,
): PendingAllocationRecord | null {
  if (hasNativePendingStore(ledger) && typeof ledger.findPendingAllocation === 'function') {
    return ledger.findPendingAllocation(query);
  }
  return findPendingAllocationInList(listPendingAllocations(ledger), query);
}

export function recordPendingAllocation(
  ledger: PendingLedgerLike,
  input: RecordPendingAllocationInput,
  opts?: RecordPendingOptions,
): PendingAllocationRecord {
  const now = input.nowMs ?? Date.now();
  const key = normalizeText(input.idempotencyKey);
  const ep = normalizeText(input.endpoint) ?? null;
  const sessionName = normalizeText(input.sessionName) ?? (ep ?? 'pending-session');
  const candidateId = buildPendingAllocationId({ accountId: input.accountId, idempotencyKey: key, sessionName, endpoint: ep });
  const candidate = { id: candidateId, accountId: input.accountId, idempotencyKey: key, sessionName, endpoint: ep };
  const existing = listPendingAllocations(ledger).find((p) => isSamePendingAllocation(p, candidate)) ?? null;
  const id = existing?.id ?? candidateId;
  const mergedEp = ep ?? existing?.endpoint ?? null;
  const rec: PendingAllocationRecord = {
    id, accountId: input.accountId, idempotencyKey: key ?? existing?.idempotencyKey, sessionName, hardware: input.hardware,
    endpoint: mergedEp, endpointStatus: mergedEp ? 'known' : 'unknown', status: 'pending_verification',
    reason: input.reason, detail: input.detail, createdAtMs: existing ? Math.min(existing.createdAtMs, now) : now, updatedAtMs: now,
  };
  if (hasNativePendingStore(ledger)) {
    ledger.upsertPendingAllocation(rec);
    return clonePendingAllocationRecord(rec);
  }
  const state = getMockState(ledger);
  state.clearedIds.delete(rec.id);
  state.records.set(rec.id, clonePendingAllocationRecord(rec));
  if (!opts?.skipMockManagedWrite) ledger.upsertManaged(toPendingManagedSentinel(rec));
  return clonePendingAllocationRecord(rec);
}

export function clearPendingAllocation(ledger: PendingLedgerLike, query: PendingAllocationQuery): boolean {
  if (hasNativePendingStore(ledger)) return ledger.clearPendingAllocation(query);
  const matched = listPendingAllocations(ledger).filter((rec) => matchesPendingAllocationQuery(rec, query));
  if (matched.length === 0) return false;
  const state = getMockState(ledger);
  const managed = ledger.listManaged();
  for (const rec of matched) {
    state.records.delete(rec.id);
    if (managed.some((m) => m.pendingAllocation?.id === rec.id)) state.clearedIds.add(rec.id);
  }
  return true;
}

export function formatPendingAllocationBlockError(
  rec: PendingAllocationRecord,
  activeAccountId?: string,
): string {
  const parts: string[] = [`账号 ${rec.accountId}`];
  if (rec.idempotencyKey) parts.push(`请求键 ${rec.idempotencyKey}`);
  parts.push(`会话 ${rec.sessionName}`);
  parts.push(rec.endpoint ? `已知端点 ${rec.endpoint}` : '端点未知');
  const mismatch =
    activeAccountId && activeAccountId !== rec.accountId
      ? `（当前活跃账号 ${activeAccountId} 与原归属不一致）`
      : '';
  return `存在待核清的挂起开卡记录（${parts.join('，')}，原因：${rec.detail}）${mismatch}；未核清前禁止另开新卡、释放、重启或停卡，请先点击「刷新」核对远端实例`;
}
