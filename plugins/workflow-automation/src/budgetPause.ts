import { findBudgetExceededReason } from './computeGate.js';
import type { RunLifecycleDeps } from './runLifecycle.js';
import type { WorkflowSettings } from './types.js';

export function pauseForBudget(
  deps: RunLifecycleDeps,
  batchId: string | null,
  settings: WorkflowSettings,
  proposedCu?: number,
): Promise<unknown> | undefined {
  if (deps.signal?.aborted) return;
  const reason = findBudgetExceededReason(deps.store, batchId, settings, proposedCu);
  if (!reason) return;
  deps.store.trip(reason);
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
  proposedCu?: number,
): Promise<boolean> {
  const notice = pauseForBudget(deps, batchId, settings, proposedCu);
  if (!notice) return false;
  await notice;
  return true;
}
