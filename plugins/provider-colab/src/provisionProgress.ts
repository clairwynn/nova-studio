import { notifyProvisionObserver } from './provisionObserver.js';
import type { GpuTier, ProvisionEvent } from '@stelaxis/plugin-sdk';
import type { AccountCooldownTracker } from './accountCooldown.js';
import type { SavedAccountMeta } from './accountStore.js';
import type { AllocAttemptFailureResult } from './pendingReconcile.js';
import type { ActiveProvisionTask } from './provisionerGuards.js';

export { notifyProvisionObserver } from './provisionObserver.js';

export function updateProvisionTarget(task: ActiveProvisionTask, name: string, account: SavedAccountMeta, hardware: GpuTier) {
  if (task.accountId !== account.id || task.hardware !== hardware) task.cooldownUntilMs = undefined;
  task.sessionName = name;
  task.accountId = account.id;
  task.accountEmail = account.email;
  task.hardware = hardware;
  task.attemptedAccounts = [...new Set([...(task.attemptedAccounts ?? []), account.email])];
}

export function emitProvisionProgress(
  task: ActiveProvisionTask, event: ProvisionEvent, onEvent: (event: ProvisionEvent) => void, onChange: () => void,
) {
  task.stage = event.stage;
  task.message = event.message;
  if (event.attempt) task.attempt = event.attempt;
  task.nextRetryAtMs = event.nextRetryAtMs;
  if (event.cooldownUntilMs) task.cooldownUntilMs = event.cooldownUntilMs;
  notifyProvisionObserver(onEvent, event);
  notifyProvisionObserver(onChange);
}

export type CooldownRejectionKind = '412_limit' | '429_rate' | 'auth_invalid' | 'quota_insufficient';

export function rejectionSwitchReason(kind: CooldownRejectionKind): string {
  if (kind === 'auth_invalid') return '当前账号凭据失效，需要重新授权';
  if (kind === '429_rate') return '当前账号触发频率限制 (429)';
  if (kind === 'quota_insufficient') return '当前账号配额或算力额度不足';
  return '当前账号触发云端限制 (412)';
}

export function cooldownBlockMessage(kind: string): string {
  if (kind === '503_exhausted') return '当前账号的所选档位暂无可用算力（503），仍在冷却期';
  if (kind === '412_limit') return '当前账号的所选档位处于云端限制冷却期（412）';
  return kind === 'auth_invalid' ? '当前账号需要重新授权' : '当前账号处于云端限制冷却期';
}

export function applyAllocationCooldown(
  cooldowns: AccountCooldownTracker | undefined, task: ActiveProvisionTask, failure: AllocAttemptFailureResult,
  emit: (event: ProvisionEvent) => void,
): CooldownRejectionKind | null {
  if (failure.suspendedPending || failure.classification === 'ambiguous_in_flight') return null;
  const kind: CooldownRejectionKind | null = failure.is412 ? '412_limit'
    : failure.classification === 'rate_429' ? '429_rate'
    : failure.classification === 'auth_reject' ? 'auth_invalid'
    : failure.classification === 'quota_insufficient' ? 'quota_insufficient' : null;
  if (!kind) return null;
  try {
    const cooldownKind = kind === 'quota_insufficient' ? '412_limit' : kind;
    const entry = cooldowns?.markCooldown(task.accountId, cooldownKind, Date.now(), rejectionSwitchReason(kind), task.hardware);
    task.cooldownUntilMs = entry?.untilMs;
  } catch {
    notifyProvisionObserver(emit, { stage: 'warning', message: '云端已拒绝本次申请，冷却记录暂未保存' });
  }
  return kind;
}

export function clearSuccessfulCooldown(
  cooldowns: AccountCooldownTracker | undefined, task: ActiveProvisionTask, emit: (event: ProvisionEvent) => void,
) {
  try {
    cooldowns?.clearCooldown(task.accountId, task.hardware);
  } catch {
    notifyProvisionObserver(emit, { stage: 'warning', message: '会话已就绪，冷却记录暂未清除' });
  }
}
