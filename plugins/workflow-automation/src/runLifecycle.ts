import { isActiveRunStatus, isTrainingDiagnosticCode, type PluginContext, type RunRecord } from '@stelaxis/plugin-sdk';
import {
  extractCheckpointFromRun, extractFinalLoss, extractSamplePreview,
  findBudgetExceededReason, findRunByDispatchKey, resolveRunSpentCu,
} from './computeGate.js';
import { extractAutoRelayCheckpoint } from './queueSchema.js';
import type { WorkflowQueueStore } from './queueStore.js';
import {
  isTerminalOrCancelledRunStatus, reconcileActiveInFlightItems, UNKNOWN_ACTIVE_RUN_MSG,
} from './runLookup.js';
import { MAX_AUTO_RELAYS, type WorkflowJobExecutor, type WorkflowNotifierPort, type WorkflowQueueItem, type WorkflowSettings } from './types.js';

export const UNCONFIRMED_DISPATCH_MSG = '上次派发中断状态未确认，暂停防重发';

export interface RunLifecycleDeps {
  store: WorkflowQueueStore;
  notifier: WorkflowNotifierPort;
  getSettings: () => WorkflowSettings;
  now: () => number;
  emitQueueUpdated: () => void;
  tickNext: () => Promise<void>;
  cancelAdoptedRun?: (itemId: string, runId: string, reason: string) => Promise<void>;
  signal?: AbortSignal;
}

export function adoptDispatchedRun(store: WorkflowQueueStore, now: () => number, itemId: string, run: RunRecord): void {
  const runKey = typeof run.config?._idempotencyKey === 'string' && run.config._idempotencyKey.trim()
    ? run.config._idempotencyKey.trim()
    : null;
  store.mutateItem(itemId, (t) => {
    t.activeRunId = run.id;
    t.relayCheckpoint = null;
    t.latestCheckpointPath = null;
    t.activeDispatchKey = t.pendingDispatchKey || runKey || t.activeDispatchKey || `${t.id}:r${t.relayCount}`;
    t.pendingDispatchKey = null;
    t.blockedReason = null;
    t.lastError = t.cancelRequested || t.userCancelled ? t.lastError : null;
    if (!t.runHistoryIds.includes(run.id)) t.runHistoryIds.push(run.id);
    t.startedAt = t.startedAt ?? run.startedAt ?? now();
    t.status = t.cancelRequested || t.userCancelled ? 'cancelling' : 'running';
  });
}

export async function reconcileInFlightItems(
  ctx: PluginContext,
  executor: WorkflowJobExecutor,
  deps: RunLifecycleDeps,
): Promise<void> {
  const handledIds = new Set<string>();
  for (const item of deps.store.listInFlightItems()) {
    if (deps.signal?.aborted) return;
    if (item.status !== 'dispatching') continue;
    handledIds.add(item.id);
    const lookup = item.pendingDispatchKey ? await findRunByDispatchKey(ctx, executor, item.pendingDispatchKey) : { state: 'unknown' as const };
    if (deps.signal?.aborted) return;
    if (lookup.state === 'found') {
      adoptDispatchedRun(deps.store, deps.now, item.id, lookup.run);
      if (isTerminalOrCancelledRunStatus(lookup.run.status)) await processRunUpdated(deps, lookup.run, false);
      else if (item.cancelRequested || item.userCancelled) {
        await deps.cancelAdoptedRun?.(item.id, lookup.run.id, item.lastError || '已人工取消');
      }
    } else {
      deps.store.mutateItem(item.id, (t) => { t.status = 'paused'; t.blockedReason = UNCONFIRMED_DISPATCH_MSG; t.lastError = UNCONFIRMED_DISPATCH_MSG; });
    }
  }
  if (deps.signal?.aborted) return;
  await reconcileActiveInFlightItems(ctx, executor, deps.store, (run) => processRunUpdated(deps, run, false), handledIds, deps.signal);
}

function pauseForBudget(
  deps: RunLifecycleDeps,
  batchId: string | null,
  settings: WorkflowSettings,
): Promise<unknown> | undefined {
  if (deps.signal?.aborted) return;
  const reason = findBudgetExceededReason(deps.store, batchId, settings);
  if (!reason) return;
  deps.store.pauseAll(reason);
  deps.emitQueueUpdated();
  return deps.notifier.notify({
    level: 'warning',
    title: 'CU 预算熔断暂停',
    body: reason,
    eventType: 'budget_reached',
    timestamp: deps.now(),
  });
}

export async function enforceBudgetPause(
  deps: RunLifecycleDeps,
  batchId: string | null,
  settings: WorkflowSettings,
): Promise<boolean> {
  const notice = pauseForBudget(deps, batchId, settings);
  if (!notice) return false;
  await notice;
  return true;
}

export function pauseUnconfirmedDispatch(deps: RunLifecycleDeps, itemId: string, err?: unknown): void {
  if (deps.signal?.aborted) return;
  const detail = err ? deps.notifier.redactSensitiveText(err instanceof Error ? err.message : String(err)) : '';
  const msg = detail ? `${UNCONFIRMED_DISPATCH_MSG}（${detail}）` : UNCONFIRMED_DISPATCH_MSG;
  deps.store.mutateItem(itemId, (t) => { t.status = 'paused'; t.blockedReason = UNCONFIRMED_DISPATCH_MSG; t.lastError = msg; });
  deps.emitQueueUpdated();
}

export async function handleDispatchError(
  deps: RunLifecycleDeps,
  item: WorkflowQueueItem,
  err: unknown,
): Promise<void> {
  if (deps.signal?.aborted) return;
  const safeErr = deps.notifier.redactSensitiveText(err instanceof Error ? err.message : String(err));
  const breaker = deps.store.recordFailureAndCheckBreaker(safeErr, item.id);
  deps.store.mutateItem(item.id, (t) => {
    t.status = 'failed';
    t.activeDispatchKey = null;
    t.pendingDispatchKey = null;
    t.lastError = safeErr;
    t.finishedAt = deps.now();
  });
  if (breaker.tripped) {
    deps.store.pauseAll(breaker.reason ?? safeErr);
    await deps.notifier.notify({
      level: 'error',
      title: '自动化队列已熔断暂停',
      body: breaker.reason ?? safeErr,
      eventType: 'circuit_breaker',
      timestamp: deps.now(),
    });
  }
  if (deps.signal?.aborted) return;
  deps.emitQueueUpdated();
  if (!breaker.tripped && !deps.store.getState().paused) await deps.tickNext();
}

async function handleFailedRun(
  deps: RunLifecycleDeps,
  fresh: WorkflowQueueItem,
  run: RunRecord,
  settings: WorkflowSettings,
  ts: number,
  allowNextTick: boolean,
): Promise<void> {
  if (deps.signal?.aborted) return;
  const failReason = deps.notifier.redactSensitiveText(run.metrics.message?.trim() || '训练任务异常中断');
  const breaker = deps.store.recordFailureAndCheckBreaker(failReason, fresh.id);
  if (breaker.tripped) {
    deps.store.mutateItem(fresh.id, (t) => { t.status = 'failed'; t.lastError = failReason; t.finishedAt = ts; });
    deps.store.pauseAll(breaker.reason ?? '连续同原因失败触发熔断暂停');
    deps.emitQueueUpdated();
    await deps.notifier.notify({ level: 'error', title: '自动化队列已熔断暂停', body: breaker.reason ?? failReason, eventType: 'circuit_breaker', timestamp: ts });
    return;
  }
  const budgetNotice = pauseForBudget(deps, fresh.batchId, settings);
  if (budgetNotice) {
    deps.store.mutateItem(fresh.id, (t) => { t.status = 'failed'; t.lastError = failReason; t.finishedAt = ts; });
    deps.emitQueueUpdated();
    await budgetNotice;
    return;
  }
  const relayCap = Math.min(fresh.maxAutoRelays, MAX_AUTO_RELAYS);
  const checkpoint = extractAutoRelayCheckpoint(run);
  if (checkpoint && fresh.autoRelayOnDisconnect && !fresh.userCancelled && fresh.relayCount < relayCap) {
    const nextRelay = fresh.relayCount + 1;
    const isPaused = deps.store.getState().paused;
    deps.store.mutateItem(fresh.id, (t) => {
      t.relayCount = nextRelay; t.pendingDispatchKey = null; t.cancelRequested = false; t.lastError = failReason;
      t.relayCheckpoint = checkpoint;
      t.status = isPaused ? 'paused' : 'relay_pending';
    });
    deps.emitQueueUpdated();
    await deps.notifier.notify({
      level: 'warning', title: `自动接力续训：${fresh.title}`,
      body: `检测到异常掉卡，已使用最新检查点排队第 ${nextRelay}/${relayCap} 次续训`, eventType: 'job_relayed', timestamp: ts,
    });
    if (allowNextTick && !isPaused) await deps.tickNext();
    return;
  }
  const finalErr = checkpoint && fresh.autoRelayOnDisconnect && fresh.relayCount >= relayCap ? `${failReason}（已达自动接力上限 ${relayCap} 次）` : failReason;
  deps.store.mutateItem(fresh.id, (t) => { t.status = 'failed'; t.lastError = finalErr; t.finishedAt = ts; });
  deps.emitQueueUpdated();
  if (fresh.notifyOnFinish) {
    await deps.notifier.notify({ level: 'error', title: `任务失败：${fresh.title}`, body: finalErr, eventType: 'job_failed', timestamp: ts });
  }
  if (allowNextTick) await deps.tickNext();
}

export async function processRunUpdated(
  deps: RunLifecycleDeps,
  run: RunRecord,
  allowNextTick: boolean,
): Promise<void> {
  if (deps.signal?.aborted) return;
  const idemKey = typeof run.config?._idempotencyKey === 'string' ? run.config._idempotencyKey.trim() : '';
  let item = deps.store.findItemByRunId(run.id) ?? (idemKey ? deps.store.findItemByDispatchKey(idemKey) : null);
  if (!item) {
    if (allowNextTick && extractAutoRelayCheckpoint(run)) await deps.tickNext();
    return;
  }
  const wasUnconfirmed =
    (item.status === 'dispatching' || item.status === 'paused') &&
    !item.activeRunId &&
    Boolean(idemKey) &&
    item.pendingDispatchKey === idemKey;
  if (wasUnconfirmed) {
    adoptDispatchedRun(deps.store, deps.now, item.id, run);
    item = deps.store.getItem(item.id) ?? item;
  }

  const isTerminal = isTerminalOrCancelledRunStatus(run.status);
  if (wasUnconfirmed && !isTerminal && (item.cancelRequested || item.userCancelled)) {
    await deps.cancelAdoptedRun?.(item.id, run.id, item.lastError || '已人工取消');
    if (deps.signal?.aborted) return;
  }
  if (item.handledTerminalRunIds.includes(run.id)) {
    if (isTerminal && !item.settledRunIds.includes(run.id)) {
      const lateDelta = resolveRunSpentCu(run, item);
      if (lateDelta > 0 && deps.store.settleRunSpend(item.id, run.id, lateDelta)) {
        deps.emitQueueUpdated();
        await enforceBudgetPause(deps, item.batchId, deps.getSettings());
      }
    }
    return;
  }
  if (item.activeRunId !== run.id) return;

  const loss = extractFinalLoss(run, item.metrics.finalLoss);
  const sample = extractSamplePreview(run, item.metrics.samplePreviewUrl);
  const runCkpt = extractCheckpointFromRun(run);
  const code = run.metrics.trainingDiagnostic?.code;
  const diagnosticCode = item.kind === 'train_grid_sweep' && isTrainingDiagnosticCode(code) ? code : undefined;
  if (!isTerminal) {
    deps.store.mutateItem(item.id, (t) => {
      if (runCkpt) t.latestCheckpointPath = runCkpt;
      if (t.blockedReason === UNKNOWN_ACTIVE_RUN_MSG && isActiveRunStatus(run.status)) t.blockedReason = null;
      t.metrics.finalLoss = loss;
      t.metrics.samplePreviewUrl = sample;
      if (diagnosticCode) t.metrics.diagnosticCode = diagnosticCode;
      if (run.metrics.step !== undefined) t.metrics.finalStep = run.metrics.step;
      if (run.metrics.totalSteps !== undefined) t.metrics.totalSteps = run.metrics.totalSteps;
    });
    if (diagnosticCode && diagnosticCode !== item.metrics.diagnosticCode) deps.emitQueueUpdated();
    return;
  }

  const spentDelta = resolveRunSpentCu(run, item);
  if (spentDelta > 0) deps.store.settleRunSpend(item.id, run.id, spentDelta);
  const ts = deps.now();
  const dur =
    run.finishedAt && run.startedAt
      ? Math.max(0, Math.round((run.finishedAt - run.startedAt) / 1000))
      : item.startedAt
        ? Math.max(0, Math.round((ts - item.startedAt) / 1000))
        : null;

  deps.store.mutateItem(item.id, (t) => {
    if (!t.handledTerminalRunIds.includes(run.id)) t.handledTerminalRunIds.push(run.id);
    if (t.activeRunId === run.id) { t.activeRunId = null; t.activeDispatchKey = null; }
    t.pendingDispatchKey = null;
    t.blockedReason = null;
    t.latestCheckpointPath = runCkpt;
    t.relayCheckpoint = null;
    t.metrics = {
      ...t.metrics,
      finalLoss: loss,
      finalStep: run.metrics.step ?? t.metrics.finalStep ?? null,
      totalSteps: run.metrics.totalSteps ?? t.metrics.totalSteps ?? null,
      durationSec: dur,
      samplePreviewUrl: sample,
      localOutputPath: run.metrics.localOutputPath ?? t.metrics.localOutputPath ?? null,
      driveOutputPath: run.metrics.driveOutputPath ?? t.metrics.driveOutputPath ?? null,
      ...(diagnosticCode ? { diagnosticCode } : {}),
    };
  });

  const fresh = deps.store.getItem(item.id);
  if (!fresh) return;
  const settings = deps.getSettings();
  if (run.status === 'completed') {
    deps.store.mutateItem(fresh.id, (t) => {
      t.status = 'completed';
      t.lastError = null;
      t.blockedReason = null;
      t.finishedAt = ts;
    });
    deps.store.resetRecentFailures();
    deps.emitQueueUpdated();
    if (fresh.notifyOnFinish) {
      await deps.notifier.notify({
        level: 'success',
        title: `任务完成：${fresh.title}`,
        body: `最终 Loss: ${loss ?? 'N/A'}，耗时 ${dur ?? 0}s`,
        eventType: 'job_completed',
        timestamp: ts,
      });
    }
    if (await enforceBudgetPause(deps, fresh.batchId, settings)) return;
    if (allowNextTick) await deps.tickNext();
    return;
  }

  if (fresh.userCancelled || fresh.cancelRequested || run.status === 'stopped' || (run.status as string) === 'cancelled') {
    const stopMsg = run.metrics.message?.trim()
      ? deps.notifier.redactSensitiveText(run.metrics.message.trim())
      : null;
    deps.store.mutateItem(fresh.id, (t) => {
      t.userCancelled = true;
      t.cancelRequested = true;
      t.status = 'cancelled';
      t.blockedReason = null;
      t.finishedAt = ts;
      t.lastError = stopMsg || t.lastError || '任务已人工停止';
    });
    deps.emitQueueUpdated();
    if (await enforceBudgetPause(deps, fresh.batchId, settings)) return;
    if (allowNextTick) await deps.tickNext();
    return;
  }

  await handleFailedRun(deps, fresh, run, settings, ts, allowNextTick);
}
