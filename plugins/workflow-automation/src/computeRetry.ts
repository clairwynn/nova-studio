import type { ComputeProvider, RunRecord } from '@stelaxis/plugin-sdk';
import type { RunLifecycleDeps } from './runLifecycle.js';
import type { WorkflowQueueItem } from './types.js';

const delays = [15, 30, 60, 300];
const seconds = (n: number) => delays[Math.min(n, delays.length - 1)]!;

/** Do not let a provider's own refresh event recursively wake a blocked dispatch. */
export class ComputeRetry {
  private waiting?: {provider?: ComputeProvider; until: number; count: number};
  private checking = false;
  wake() { this.waiting = undefined; }
  get probing() { return this.checking; }

  async inspect<T extends {ok: boolean; lowBalance?: boolean}>(
    provider: ComputeProvider | undefined, now: () => number, check: () => Promise<T>,
  ): Promise<T | undefined> {
    const prior = this.waiting;
    if (prior && prior.provider === provider && now() < prior.until) return;
    this.checking = true;
    try {
      const result = await check();
      const count = prior?.provider === provider ? prior?.count ?? 0 : 0;
      this.waiting = result.ok || result.lowBalance ? undefined :
        {provider, count: count + 1, until: now() + seconds(count) * 1000};
      return result;
    } finally { this.checking = false; }
  }
}

export function retryCapacity(
  deps: RunLifecycleDeps, item: WorkflowQueueItem, reason: string, run?: RunRecord, diagnosticCode?: string,
) {
  // Never repeat a possibly accepted job or treat an HTTP error during training/download as capacity.
  if (item.userCancelled || item.cancelRequested || run?.session || run?.metrics.preflightOk ||
      run?.config.launchPending || (run?.metrics.step ?? 0) > 0 ||
      /待核|结果不明|未核实|下载|模型源|download|pending|ambiguous/i.test(reason)) return false;
  const probe = diagnosticCode ? `${reason} ${diagnosticCode}` : reason;
  const capacity = /(?:^|\b(?:HTTP|status|code|error)\s*[:=]?\s*|[(（]|(?:开卡|分配|返回).{0,20})(?:503|412)(?:$|[\s)）:;,.，。]|_)|无可用\s*(?:GPU|显卡|云卡)|no (?:available |free )?(?:gpu|accelerator)|capacity_503|limit_412|TooManyAssignmentsError|资源不足.{0,8}排队|并发上限|所有算力账号均在冷却中/i;
  if (!capacity.test(probe)) return false;
  const count = item.capacityRetries ?? 0;
  const wait = Math.ceil(seconds(count) * (1 + Math.random() * 0.25));
  const paused = deps.store.getState().paused;
  deps.store.mutateItem(item.id, t => {
    t.capacityRetries = count + 1;
    t.retryCount = (t.retryCount ?? 0) + 1;
    t.status = paused ? 'paused' : 'waiting_schedule';
    t.scheduleAt = deps.now() + wait * 1000;
    t.pendingDispatchKey = t.activeDispatchKey = t.activeRunId = null;
    t.finishedAt = null;
    t.lastError = reason;
    t.blockedReason = '算力暂不可用，' + wait + ' 秒后重试';
  });
  deps.emitQueueUpdated();
  return true;
}
