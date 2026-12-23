export type AccountCooldownKind = '412_limit' | '503_exhausted';

export interface AccountCooldownEntry {
  accountId: string;
  kind: AccountCooldownKind;
  untilMs: number;
  reason?: string;
}

export const DEFAULT_COOLDOWN_412_MS = 10 * 60_000;
export const DEFAULT_COOLDOWN_503_MS = 2 * 60_000;

export class AccountCooldownTracker {
  private readonly entries = new Map<string, AccountCooldownEntry>();
  private readonly limit412Ms: number;
  private readonly exhausted503Ms: number;
  private readonly now: () => number;

  constructor(opts?: { limit412Ms?: number; exhausted503Ms?: number; now?: () => number }) {
    this.limit412Ms = opts?.limit412Ms ?? DEFAULT_COOLDOWN_412_MS;
    this.exhausted503Ms = opts?.exhausted503Ms ?? DEFAULT_COOLDOWN_503_MS;
    this.now = opts?.now ?? (() => Date.now());
  }

  markCooldown(
    accountId: string,
    kind: AccountCooldownKind,
    nowMs = this.now(),
    reason?: string,
  ): AccountCooldownEntry {
    const durationMs = kind === '412_limit' ? this.limit412Ms : this.exhausted503Ms;
    const nextUntil = nowMs + Math.max(0, durationMs);
    const existing = this.entries.get(accountId);
    const keepExisting = Boolean(existing && existing.untilMs > nextUntil);
    const entry: AccountCooldownEntry = {
      accountId,
      kind: keepExisting ? existing!.kind : kind,
      untilMs: keepExisting ? existing!.untilMs : nextUntil,
      reason: reason ?? existing?.reason,
    };
    this.entries.set(accountId, entry);
    return { ...entry };
  }

  getCooldown(accountId: string, nowMs = this.now()): AccountCooldownEntry | null {
    const entry = this.entries.get(accountId);
    if (!entry) return null;
    if (entry.untilMs <= nowMs) {
      this.entries.delete(accountId);
      return null;
    }
    return { ...entry };
  }

  getCooldownUntilMs(accountId: string, nowMs = this.now()): number | undefined {
    return this.getCooldown(accountId, nowMs)?.untilMs;
  }

  listActiveCooldowns(nowMs = this.now()): Record<string, AccountCooldownEntry> {
    const out: Record<string, AccountCooldownEntry> = {};
    for (const [id, entry] of this.entries.entries()) {
      if (entry.untilMs <= nowMs) {
        this.entries.delete(id);
      } else {
        out[id] = { ...entry };
      }
    }
    return out;
  }

  clearCooldown(accountId: string): void {
    this.entries.delete(accountId);
  }

  clearAll(): void {
    this.entries.clear();
  }
}
