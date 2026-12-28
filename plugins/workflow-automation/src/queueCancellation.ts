import {protectedQueueSession} from './queuePolicy.js';
import type { RunRecord } from '@stelaxis/plugin-sdk';
import { isTerminalOrCancelledRunStatus, readLocalRun } from './runLookup.js';
import type { WorkflowSchedulerOptions } from './scheduler.js';
import type { WorkflowQueueItem } from './types.js';

export async function forwardQueueCancel(
  { ctx, store, executor, notifier }: Pick<WorkflowSchedulerOptions, 'ctx' | 'store' | 'executor' | 'notifier'>,
  { itemId, runId, reason, stopSession = false, observedRun, signal }: {
    itemId: string; runId: string; reason: string; stopSession?: boolean; observedRun?: RunRecord | null; signal?: AbortSignal;
  },
): Promise<void> {
  if (signal?.aborted) return;
  const item = store.getItem(itemId);
  if (!item || item.status !== 'cancelling' || item.activeRunId !== runId || item.cancelRequestStatus !== undefined) return;
  const run = readLocalRun(ctx, runId) ?? (observedRun?.id === runId ? observedRun : null);
  if (run && isTerminalOrCancelledRunStatus(run.status)) return;

  const recordOutcome = (status: NonNullable<WorkflowQueueItem['cancelRequestStatus']>, error?: string) => {
    if (signal?.aborted) return null;
    const safeError = error ? notifier.redactSensitiveText(error) : '';
    return store.mutateItem(itemId, (current) => {
      if (current.status !== 'cancelling' || current.activeRunId !== runId) return;
      current.cancelRequestStatus = status;
      if (safeError) current.lastError = `${reason}（${safeError}）`;
    });
  };

  if (run?.status === 'cancelling') {
    recordOutcome('accepted');
    return;
  }

  // A missing response can outlive this scheduler. Arm the guard before contacting the workload.
  const pending = recordOutcome('pending');
  if (signal?.aborted || pending?.status !== 'cancelling' || pending.activeRunId !== runId || pending.cancelRequestStatus !== 'pending') return;
  try {
    const receipt = await executor.cancelJob?.(runId, {stopSession:stopSession&&!protectedQueueSession(run)});
    if (receipt?.accepted === true) recordOutcome('accepted');
    else if (receipt?.accepted === false) recordOutcome('failed', receipt.error || '训练服务未接受取消请求');
    else recordOutcome('pending', '取消结果未确认，请查看训练任务状态');
  } catch {
    recordOutcome('pending', '取消回执传输失败，请查看训练任务状态');
  }
}
