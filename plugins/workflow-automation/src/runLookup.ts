import { isActiveRunStatus, isTerminalRunStatus, type PluginContext, type RunRecord } from '@stelaxis/plugin-sdk';
import type { WorkflowQueueStore } from './queueStore.js';
import type { WorkflowJobExecutor, WorkflowQueueItem } from './types.js';

export const UNKNOWN_ACTIVE_RUN_MSG = '重启后本地运行记录缺失且执行器状态未确认，保留运行编号等待终态确认';

export type ActiveRunLookupResult =
  | { state: 'found'; run: RunRecord }
  | { state: 'unknown' };

export function isTerminalOrCancelledRunStatus(status: unknown): boolean {
  if (typeof status !== 'string') return false;
  return isTerminalRunStatus(status as RunRecord['status']) || status === 'cancelled';
}

export function resolveItemDispatchKey(
  item: Pick<WorkflowQueueItem, 'id' | 'relayCount' | 'activeDispatchKey' | 'pendingDispatchKey'>,
): string {
  const activeKey = typeof item.activeDispatchKey === 'string' ? item.activeDispatchKey.trim() : '';
  if (activeKey) return activeKey;
  const pendingKey = typeof item.pendingDispatchKey === 'string' ? item.pendingDispatchKey.trim() : '';
  if (pendingKey) return pendingKey;
  return `${item.id}:r${item.relayCount}`;
}

function normalizeMatchingRunRecord(candidate: unknown, expectedRunId: string): RunRecord | null {
  if (!candidate || typeof candidate !== 'object') return null;
  const rec = candidate as Partial<RunRecord>;
  if (typeof rec.id !== 'string' || rec.id !== expectedRunId || typeof rec.status !== 'string') return null;
  if (rec.metrics && typeof rec.metrics === 'object' && rec.config && typeof rec.config === 'object') {
    return rec as RunRecord;
  }
  return {
    ...(rec as RunRecord),
    config: rec.config && typeof rec.config === 'object' ? rec.config : {},
    metrics: rec.metrics && typeof rec.metrics === 'object' ? rec.metrics : {},
  };
}

export function readLocalRun(ctx: PluginContext, runId: string): RunRecord | null {
  const id = runId.trim();
  if (!id) return null;
  try {
    return normalizeMatchingRunRecord(ctx.runs.getRun(id), id);
  } catch {
    return null;
  }
}

export async function lookupActiveRun(
  ctx: PluginContext,
  executor: WorkflowJobExecutor,
  item: WorkflowQueueItem,
  signal?: AbortSignal,
): Promise<ActiveRunLookupResult> {
  if (signal?.aborted) return { state: 'unknown' };
  const runId = typeof item.activeRunId === 'string' ? item.activeRunId.trim() : '';
  if (!runId) return { state: 'unknown' };

  const local = readLocalRun(ctx, runId);
  if (local) return { state: 'found', run: local };

  if (typeof executor.getRun === 'function') {
    try {
      const byId = normalizeMatchingRunRecord(await executor.getRun(runId), runId);
      if (byId && !signal?.aborted) return { state: 'found', run: byId };
    } catch {
      // Fall through to idempotency key lookup
    }
  }

  if (signal?.aborted) return { state: 'unknown' };
  if (typeof executor.findRunByIdempotencyKey === 'function') {
    const key = resolveItemDispatchKey(item);
    try {
      const byKey = normalizeMatchingRunRecord(await executor.findRunByIdempotencyKey(key), runId);
      if (byKey && !signal?.aborted) return { state: 'found', run: byKey };
    } catch {
      // Fall through to local list scan
    }
  }

  if (signal?.aborted) return { state: 'unknown' };
  if (typeof ctx.runs.listRuns === 'function') {
    try {
      const hit =
        ctx.runs.listRuns({ kind: 'train', limit: 200 }).find((r) => r.id === runId) ??
        ctx.runs.listRuns({ limit: 200 }).find((r) => r.id === runId);
      const normalized = normalizeMatchingRunRecord(hit, runId);
      if (normalized) return { state: 'found', run: normalized };
    } catch {
      // Treat as unknown
    }
  }

  return { state: 'unknown' };
}

export async function reconcileActiveInFlightItems(
  ctx: PluginContext,
  executor: WorkflowJobExecutor,
  store: WorkflowQueueStore,
  onTerminalRun: (run: RunRecord) => Promise<void>,
  excludeIds?: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<boolean> {
  let changed = false;
  for (const item of store.listInFlightItems()) {
    if (signal?.aborted) return changed;
    if (item.status === 'dispatching' || excludeIds?.has(item.id)) continue;
    const preservedStatus = item.userCancelled || item.cancelRequested ? 'cancelling' : item.status;
    if (!item.activeRunId) {
      if (preservedStatus !== item.status || item.blockedReason !== UNKNOWN_ACTIVE_RUN_MSG) {
        store.mutateItem(item.id, (t) => {
          t.status = preservedStatus;
          t.blockedReason = UNKNOWN_ACTIVE_RUN_MSG;
        });
        changed = true;
      }
      continue;
    }

    const lookup = await lookupActiveRun(ctx, executor, item, signal);
    if (signal?.aborted) return changed;
    if (lookup.state === 'found') {
      if (isTerminalOrCancelledRunStatus(lookup.run.status)) {
        await onTerminalRun(lookup.run);
        changed = true;
        continue;
      }
      const nextBlocked = isActiveRunStatus(lookup.run.status)
        ? (item.blockedReason === UNKNOWN_ACTIVE_RUN_MSG ? null : item.blockedReason)
        : UNKNOWN_ACTIVE_RUN_MSG;
      if (preservedStatus !== item.status || nextBlocked !== item.blockedReason) {
        store.mutateItem(item.id, (t) => {
          t.status = preservedStatus;
          t.blockedReason = nextBlocked;
        });
        changed = true;
      }
      continue;
    }

    if (preservedStatus !== item.status || item.blockedReason !== UNKNOWN_ACTIVE_RUN_MSG) {
      store.mutateItem(item.id, (t) => {
        t.status = preservedStatus;
        t.blockedReason = UNKNOWN_ACTIVE_RUN_MSG;
      });
      changed = true;
    }
  }
  return changed;
}
