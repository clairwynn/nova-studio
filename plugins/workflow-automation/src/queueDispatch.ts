import type { RelayCheckpointValidation } from '@stelaxis/plugin-sdk';
import type { WorkflowQueueStore } from './queueStore.js';
import type { WorkflowJobExecutor, WorkflowQueueItem } from './types.js';

export function checkQueuedRelay(executor: WorkflowJobExecutor, item: WorkflowQueueItem): RelayCheckpointValidation {
  const checkpoint = item.relayCheckpoint;
  if (!checkpoint) {
    if(item.handoff?.handoffMode==='resumeStatePath')return {state:'ready'};
    return item.relayCount > 0 || item.status === 'relay_pending'
      ? { state: 'invalid', reason: '接力任务缺少关联训练轮次的已核验检查点，请手动恢复' }
      : { state: 'ready' };
  }
  return executor.verifyRelayCheckpoint?.(item, checkpoint)
    ?? { state: 'invalid', reason: '训练服务不支持重新核验接力检查点' };
}

export function explicitResumePath(item: WorkflowQueueItem): string | undefined {
  const manual = item.payload.resumeCheckpointPath;
  return item.relayCheckpoint?.localPath ?? (typeof manual === 'string' ? manual : undefined);
}

export function markDispatchSubmitted(store: WorkflowQueueStore, itemId: string, dispatchKey: string): WorkflowQueueItem | null {
  return store.mutateItem(itemId, (item) => {
    item.status = 'dispatching';
    item.pendingDispatchKey = dispatchKey;
    item.blockedReason = null;
  });
}
