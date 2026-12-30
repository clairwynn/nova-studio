import fs from 'node:fs';
import { VALID_GPU_TIERS, type GpuTier } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import { atomicWriteJson } from './atomicFs.js';
import { isValidAccountId } from './validators.js';

export type AccountCooldownKind = '412_limit' | '503_exhausted' | '429_rate' | 'auth_invalid';

export interface AccountCooldownEntry {
  accountId: string;
  kind: AccountCooldownKind;
  untilMs: number;
  tier?: GpuTier;
  consecutive?: number;
  reason?: string;
}

export const DEFAULT_COOLDOWN_412_MS = 10 * 60_000;
export const DEFAULT_COOLDOWN_503_MS = 2 * 60_000;
const AUTH_UNTIL_RELOGIN = 8.64e15;
const storedEntry = z.object({
  accountId: z.string().refine(isValidAccountId),
  kind: z.enum(['412_limit', '503_exhausted', '429_rate', 'auth_invalid']),
  untilMs: z.number().int().min(0).max(AUTH_UNTIL_RELOGIN),
  tier: z.enum(VALID_GPU_TIERS).optional(),
  consecutive: z.number().int().min(1).max(6).optional(),
  reason: z.string().optional(),
});

function key(accountId: string, tier?: GpuTier): string {
  return accountId + ':' + (tier ?? '*');
}

type CooldownOptions = {
  file?: string; read?: () => unknown; write?: (rows: AccountCooldownEntry[]) => void;
  limit412Ms?: number; exhausted503Ms?: number; now?: () => number;
};

function readEntries(options?: CooldownOptions): AccountCooldownEntry[] {
  try {
    const value: unknown = options?.read ? options.read()
      : options?.file ? JSON.parse(fs.readFileSync(options.file, 'utf8')) : undefined;
    if (!Array.isArray(value)) return [];
    return (value as unknown[]).flatMap((row) => {
      const parsed = storedEntry.safeParse(row);
      return parsed.success ? [parsed.data] : [];
    });
  } catch {
    return [];
  }
}

export class AccountCooldownTracker {
  private readonly entries: Map<string, AccountCooldownEntry>;

  constructor(private readonly options?: CooldownOptions) {
    this.entries = new Map(readEntries(options).map((entry) => [key(entry.accountId, entry.tier), entry]));
  }

  private now() { return this.options?.now?.() ?? Date.now(); }

  private save(): void {
    const entries = Array.from(this.entries.values());
    if (this.options?.write) this.options.write(entries);
    else if (this.options?.file) atomicWriteJson(this.options.file, entries);
  }

  markCooldown(accountId: string, kind: AccountCooldownKind, nowMs = this.now(), reason?: string, tier?: GpuTier): AccountCooldownEntry {
    const scope = kind === '429_rate' || kind === 'auth_invalid' ? undefined : tier;
    const id = key(accountId, scope);
    const existing = this.entries.get(id);
    const duration = kind === '503_exhausted' ? this.options?.exhausted503Ms ?? DEFAULT_COOLDOWN_503_MS
      : this.options?.limit412Ms ?? DEFAULT_COOLDOWN_412_MS;
    const consecutive = existing?.kind === kind ? Math.min(6, (existing.consecutive ?? 1) + 1) : 1;
    const untilMs = kind === 'auth_invalid' ? AUTH_UNTIL_RELOGIN : nowMs + duration * 2 ** (consecutive - 1);
    if (existing && existing.untilMs > untilMs) return { ...existing };
    const entry = { accountId, kind, untilMs, tier: scope, reason, consecutive };
    this.entries.set(id, entry);
    this.save();
    return { ...entry };
  }

  getCooldown(accountId: string, nowMs = this.now(), tier?: GpuTier): AccountCooldownEntry | null {
    const matches = [this.entries.get(key(accountId)), tier ? this.entries.get(key(accountId, tier)) : undefined]
      .filter((entry): entry is AccountCooldownEntry => Boolean(entry && entry.untilMs > nowMs));
    const active = matches.sort((a, b) => b.untilMs - a.untilMs)[0];
    return active ? { ...active } : null;
  }

  getCooldownUntilMs(accountId: string, nowMs = this.now(), tier?: GpuTier): number | undefined {
    return this.getCooldown(accountId, nowMs, tier)?.untilMs;
  }

  listActiveCooldowns(nowMs = this.now()): Record<string, AccountCooldownEntry> {
    const out: Record<string, AccountCooldownEntry> = {};
    for (const entry of this.entries.values()) {
      if (entry.untilMs <= nowMs) continue;
      if ((out[entry.accountId]?.untilMs ?? 0) < entry.untilMs) out[entry.accountId] = { ...entry };
    }
    return out;
  }

  clearCooldown(accountId: string, tier?: GpuTier): void {
    let changed = false;
    for (const [id, entry] of this.entries) {
      if (entry.accountId === accountId && (!tier || entry.tier === tier || entry.kind === '429_rate')) {
        changed = this.entries.delete(id) || changed;
      }
    }
    if (changed) this.save();
  }

  clearAll(): void {
    this.entries.clear();
    this.save();
  }
}
