import fs from 'node:fs';
import path from 'node:path';
import type { GpuTier } from '@stelaxis/plugin-sdk';
import { atomicWriteJson } from './atomicFs.js';
import { DEFAULT_COLAB_SETTINGS, parseColabDefaults, type ColabDefaults } from './ledgerDefaults.js';
import {
  clonePendingAllocationRecord,
  findPendingAllocationInList,
  isSamePendingAllocation,
  matchesPendingAllocationQuery,
  type PendingAllocationQuery,
  type PendingAllocationRecord,
} from './pendingAllocStore.js';

export { DEFAULT_COLAB_SETTINGS, parseColabDefaults, type ColabDefaults } from './ledgerDefaults.js';
export type { PendingAllocationQuery, PendingAllocationReason, PendingAllocationRecord } from './pendingAllocStore.js';

export interface SessionPolicy {
  maxRuntimeSec: number | null;
  idleTimeoutSec: number | null;
  maxSpendCu: number | null;
  minBalanceCu: number | null;
  winddownGraceSec: number;
}

export interface ManagedSessionRecord {
  name: string;
  accountId: string;
  endpoint: string;
  hardware: GpuTier;
  gpuName?: string;
  vramMib?: number;
  region?: string;
  highMem: boolean;
  startedAtMs: number;
  policy: SessionPolicy;
  autoStopAtMs: number | null;
  watchdogArmed: boolean;
  /** Set durably before handing this session to a second workload. */
  reused?: boolean;
  driveMounted: boolean;
  estimatedSpendCu: number;
  lastSpendTickMs: number;
  guardWarnings: string[];
  guardStopError?: string;
  idempotencyKey?: string;
  /** Only populated by minimal-mock fallback sentinels; never stored inside real ColabLedgerStore.managed. */
  pendingAllocation?: PendingAllocationRecord;
}

export interface StoppedSessionRecord {
  name: string;
  accountId: string;
  endpoint: string;
  hardware: string;
  gpuName?: string;
  startedAtMs: number;
  stoppedAtMs: number;
  reason: 'user' | 'cli' | 'cost_guard' | 'automatic' | 'vanished';
  estimatedSpendCu: number;
}

export interface MeasuredHardwareRate {
  key: string;
  rateCuPerHour: number;
  measuredAtMs: number;
}

interface LedgerDiskShape {
  version: 1;
  managed: ManagedSessionRecord[];
  recentlyEnded: StoppedSessionRecord[];
  measuredRates: MeasuredHardwareRate[];
  pendingAllocations: PendingAllocationRecord[];
}

export function hardwareRateKey(hardware: string, highMem: boolean, vramMib?: number): string {
  const hw = hardware.toUpperCase();
  if (hw === 'A100') {
    const is80 = highMem || (typeof vramMib === 'number' && vramMib >= 60_000);
    return is80 ? 'A100:80G' : 'A100:40G';
  }
  if (hw === 'CPU' || hw === 'NONE' || hw === 'T4') {
    return `${hw === 'NONE' ? 'CPU' : hw}:${highMem ? 'HIGH' : 'STD'}`;
  }
  return hw;
}

export class ColabLedgerStore {
  private readonly ledgerFile: string;
  private readonly defaultsFile: string;
  private data: LedgerDiskShape;
  private defaults: ColabDefaults;

  constructor(dataDir: string) {
    this.ledgerFile = path.join(dataDir, 'ledger.json');
    this.defaultsFile = path.join(dataDir, 'defaults.json');
    this.data = this.loadLedger();
    this.defaults = this.loadDefaults();
  }

  private loadLedger(): LedgerDiskShape {
    const empty: LedgerDiskShape = { version: 1, managed: [], recentlyEnded: [], measuredRates: [], pendingAllocations: [] };
    if (!fs.existsSync(this.ledgerFile)) return empty;
    try {
      const raw = JSON.parse(fs.readFileSync(this.ledgerFile, 'utf8')) as Partial<LedgerDiskShape>;
      return {
        version: 1,
        managed: Array.isArray(raw.managed) ? raw.managed : [],
        recentlyEnded: Array.isArray(raw.recentlyEnded) ? raw.recentlyEnded.slice(0, 30) : [],
        measuredRates: Array.isArray(raw.measuredRates) ? raw.measuredRates : [],
        pendingAllocations: Array.isArray(raw.pendingAllocations) ? raw.pendingAllocations : [],
      };
    } catch {
      return empty;
    }
  }

  private loadDefaults(): ColabDefaults {
    if (!fs.existsSync(this.defaultsFile)) return { ...DEFAULT_COLAB_SETTINGS };
    try {
      const raw = JSON.parse(fs.readFileSync(this.defaultsFile, 'utf8')) as unknown;
      return parseColabDefaults(raw);
    } catch {
      return { ...DEFAULT_COLAB_SETTINGS };
    }
  }

  private saveLedger(): void {
    atomicWriteJson(this.ledgerFile, this.data);
  }

  getDefaults(): ColabDefaults {
    return { ...this.defaults };
  }

  updateDefaults(patch: Partial<ColabDefaults>): ColabDefaults {
    const merged = parseColabDefaults({ ...this.defaults, ...patch });
    this.defaults = merged;
    atomicWriteJson(this.defaultsFile, merged);
    return { ...merged };
  }

  resetDefaults(): ColabDefaults {
    this.defaults = { ...DEFAULT_COLAB_SETTINGS };
    atomicWriteJson(this.defaultsFile, this.defaults);
    return { ...this.defaults };
  }

  hasConfirmedNoBillableRecords(): boolean {
    if (this.data.managed.length || this.data.pendingAllocations.length) return false;
    try {
      const stored = JSON.parse(fs.readFileSync(this.ledgerFile, 'utf8')) as Partial<LedgerDiskShape>;
      return stored.version === 1 && Array.isArray(stored.managed) && stored.managed.length === 0 &&
        (stored.pendingAllocations === undefined || (Array.isArray(stored.pendingAllocations) && stored.pendingAllocations.length === 0));
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }

  listManaged(): ManagedSessionRecord[] {
    return this.data.managed.map((m) => ({ ...m, policy: { ...m.policy }, guardWarnings: [...m.guardWarnings] }));
  }

  getManaged(nameOrEndpoint: string, accountId?: string): ManagedSessionRecord | null {
    const hit = this.data.managed.find(
      (m) => (m.name === nameOrEndpoint || m.endpoint === nameOrEndpoint) && (!accountId || m.accountId === accountId),
    );
    return hit ? { ...hit, policy: { ...hit.policy }, guardWarnings: [...hit.guardWarnings] } : null;
  }

  upsertManaged(rec: ManagedSessionRecord, clearPending?: PendingAllocationQuery): void {
    const managed = [...this.data.managed];
    const byEp = rec.endpoint
      ? managed.findIndex((m) => Boolean(m.endpoint) && m.endpoint === rec.endpoint && m.accountId === rec.accountId)
      : -1;
    if (byEp >= 0) {
      managed[byEp] = rec;
    } else {
      const sameIdx = managed.findIndex((m) => m.name === rec.name && m.accountId === rec.accountId);
      if (sameIdx >= 0) {
        const existing = managed[sameIdx]!;
        if (existing.endpoint && rec.endpoint && existing.endpoint !== rec.endpoint) {
          throw new Error(`账号 ${rec.accountId} 已存在同名活跃会话 ${rec.name}（${existing.endpoint}），拒绝覆盖以免漏计费`);
        }
        managed[sameIdx] = rec;
      } else {
        managed.push(rec);
      }
    }
    const pendingAllocations = clearPending ? this.data.pendingAllocations.filter(
      (p) => !matchesPendingAllocationQuery(p, clearPending),
    ) : this.data.pendingAllocations;
    const next = { ...this.data, managed, pendingAllocations };
    atomicWriteJson(this.ledgerFile, next);
    this.data = next;
  }

  patchManaged(nameOrEndpoint: string, patch: Partial<ManagedSessionRecord>, accountId?: string): ManagedSessionRecord | null {
    const idx = this.data.managed.findIndex(
      (m) => (m.name === nameOrEndpoint || m.endpoint === nameOrEndpoint) && (!accountId || m.accountId === accountId),
    );
    if (idx < 0) return null;
    const cur = this.data.managed[idx]!;
    const next: ManagedSessionRecord = {
      ...cur,
      ...patch,
      policy: patch.policy ? { ...cur.policy, ...patch.policy } : cur.policy,
    };
    this.data.managed[idx] = next;
    this.saveLedger();
    return { ...next };
  }

  markEnded(nameOrEndpoint: string, reason: StoppedSessionRecord['reason'], accountId?: string): StoppedSessionRecord | null {
    const idx = this.data.managed.findIndex(
      (m) => (m.name === nameOrEndpoint || m.endpoint === nameOrEndpoint) && (!accountId || m.accountId === accountId),
    );
    if (idx < 0) return null;
    const [removed] = this.data.managed.splice(idx, 1);
    const ended: StoppedSessionRecord = {
      name: removed!.name,
      accountId: removed!.accountId,
      endpoint: removed!.endpoint,
      hardware: removed!.hardware,
      gpuName: removed!.gpuName,
      startedAtMs: removed!.startedAtMs,
      stoppedAtMs: Date.now(),
      reason,
      estimatedSpendCu: Math.round(removed!.estimatedSpendCu * 100) / 100,
    };
    this.data.recentlyEnded = [ended, ...this.data.recentlyEnded].slice(0, 30);
    this.saveLedger();
    return ended;
  }

  listRecentlyEnded(): StoppedSessionRecord[] {
    return [...this.data.recentlyEnded];
  }

  getMeasuredRate(key: string): number | null {
    const found = this.data.measuredRates.find((r) => r.key === key);
    return found ? found.rateCuPerHour : null;
  }

  setMeasuredRate(key: string, rateCuPerHour: number): void {
    const idx = this.data.measuredRates.findIndex((r) => r.key === key);
    const entry: MeasuredHardwareRate = { key, rateCuPerHour, measuredAtMs: Date.now() };
    if (idx >= 0) this.data.measuredRates[idx] = entry;
    else this.data.measuredRates.push(entry);
    this.saveLedger();
  }

  listPendingAllocations(): PendingAllocationRecord[] {
    return this.data.pendingAllocations.map(clonePendingAllocationRecord);
  }

  findPendingAllocation(query: PendingAllocationQuery): PendingAllocationRecord | null {
    return findPendingAllocationInList(this.data.pendingAllocations, query);
  }

  upsertPendingAllocation(rec: PendingAllocationRecord): void {
    const clean = clonePendingAllocationRecord(rec);
    const matches = this.data.pendingAllocations.filter((p) => isSamePendingAllocation(p, clean));
    if (matches.length > 0) {
      const first = matches[0]!;
      const mergedEp = clean.endpoint ?? matches.find((p) => p.endpoint)?.endpoint ?? null;
      const merged: PendingAllocationRecord = {
        ...clean,
        id: first.id,
        idempotencyKey: clean.idempotencyKey ?? matches.find((p) => p.idempotencyKey)?.idempotencyKey,
        endpoint: mergedEp,
        endpointStatus: mergedEp ? 'known' : 'unknown',
        createdAtMs: Math.min(clean.createdAtMs, ...matches.map((p) => p.createdAtMs)),
      };
      let inserted = false;
      this.data.pendingAllocations = this.data.pendingAllocations.flatMap((p) => {
        if (!isSamePendingAllocation(p, clean)) return [p];
        if (inserted) return [];
        inserted = true;
        return [merged];
      });
    } else {
      this.data.pendingAllocations.push(clean);
    }
    this.saveLedger();
  }

  clearPendingAllocation(query: PendingAllocationQuery): boolean {
    const before = this.data.pendingAllocations.length;
    const pendingAllocations = this.data.pendingAllocations.filter((p) => !matchesPendingAllocationQuery(p, query));
    if (pendingAllocations.length === before) return false;
    const next = { ...this.data, pendingAllocations };
    atomicWriteJson(this.ledgerFile, next);
    this.data = next;
    return true;
  }
}
