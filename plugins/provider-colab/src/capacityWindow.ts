import type { GpuTier } from '@stelaxis/plugin-sdk';
import type { AccountCooldownEntry, AccountCooldownTracker } from './accountCooldown.js';
import { cooldownBlockMessage } from './provisionProgress.js';

/** A 503 recorded by this attempt may permit its own bounded retry. A subsequent
 * request, another account, a different tier or a renewed cooldown cannot inherit it. */
export class CapacityWindow {
  private own?: AccountCooldownEntry;
  constructor(private readonly tracker?: AccountCooldownTracker) {}

  get untilMs() { return this.own?.untilMs; }

  async attempt<T extends { ok: boolean; is503?: boolean; suspendedPending?: boolean }>(
    accountId: string, tier: GpuTier, dispatch: (check: () => void) => Promise<T>,
  ): Promise<T> {
    const check = () => this.assertAvailable(accountId, tier);
    check();
    const result = await dispatch(check);
    if (!result.ok && result.is503 && !result.suspendedPending && this.tracker) {
      // Persist once per account and tier, before waking the next queued request.
      // Do not extend the cooldown on every retry of this same task.
      const current = this.tracker.getCooldown(accountId, Date.now(), tier);
      if (!current) this.own = this.tracker.markCooldown(accountId, '503_exhausted', Date.now(), '503 暂无空闲算力', tier);
    }
    return result;
  }

  assertAvailable(accountId: string, tier: GpuTier) {
    const now = Date.now();
    const current = this.tracker?.getCooldown(accountId, now, tier);
    if (!current) return;
    if (current.kind === '503_exhausted' && current.tier === tier && this.own?.accountId === accountId &&
        this.own.tier === tier && this.own.untilMs === current.untilMs && this.own.consecutive === current.consecutive &&
        !this.tracker?.getCooldown(accountId, now)) return;
    throw new Error(cooldownBlockMessage(current.kind));
  }

  nextFallback(accountId: string, remaining: GpuTier[]): GpuTier | undefined {
    while (remaining.length) {
      const next = remaining.shift()!;
      if (!this.tracker?.getCooldown(accountId, Date.now(), next)) return next;
    }
    return undefined;
  }
}
