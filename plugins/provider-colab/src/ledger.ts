import fs from 'node:fs';
import path from 'node:path';
import { VALID_GPU_TIERS, type GpuTier } from '@nova/plugin-sdk';

export interface ColabDefaults {
  maxRuntimeSec: number | null;
  maxSpendCu: number | null;
  minBalanceCu: number | null;
  idleTimeoutSec: number | null;
  maxConcurrentSessions: number;
  maxAttempts: number;
  retryDelaySec: number;
  maxWaitSec: number;
  onExhausted: 'stop_and_fail' | 'keep_last';
  usagePollActiveSec: number;
  usagePollIdleSec: number;
  accelerator: GpuTier;
  highMem: boolean;
  minVramMib: number;
  winddownGraceSec: number;
}

export const DEFAULT_COLAB_SETTINGS: ColabDefaults = {
  maxRuntimeSec: 7200,
  maxSpendCu: null,
  minBalanceCu: null,
  idleTimeoutSec: null,
  maxConcurrentSessions: 2,
  maxAttempts: 3,
  retryDelaySec: 20,
  maxWaitSec: 1800,
  onExhausted: 'stop_and_fail',
  usagePollActiveSec: 30,
  usagePollIdleSec: 300,
  accelerator: 'L4',
  highMem: false,
  minVramMib: 0,
  winddownGraceSec: 300,
};

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = typeof val === 'number' ? Math.round(val) : fallback;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clampNullableNum(val: unknown, fallback: number | null, min: number, max: number, integer = false): number | null {
  if (val === null) return null;
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  const n = integer ? Math.round(val) : val;
  return Math.max(min, Math.min(max, n));
}

export function parseColabDefaults(raw: unknown): ColabDefaults {
  const obj = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const accRaw = typeof obj.accelerator === 'string' ? obj.accelerator : DEFAULT_COLAB_SETTINGS.accelerator;
  const accelerator = (VALID_GPU_TIERS as readonly string[]).includes(accRaw)
    ? (accRaw as GpuTier)
    : DEFAULT_COLAB_SETTINGS.accelerator;
  const onExhausted = obj.onExhausted === 'keep_last' ? 'keep_last' : 'stop_and_fail';

  return {
    maxRuntimeSec: clampNullableNum(obj.maxRuntimeSec, DEFAULT_COLAB_SETTINGS.maxRuntimeSec, 300, 86_400, true),
    maxSpendCu: clampNullableNum(obj.maxSpendCu, DEFAULT_COLAB_SETTINGS.maxSpendCu, 0.1, 10_000, false),
    minBalanceCu: clampNullableNum(obj.minBalanceCu, DEFAULT_COLAB_SETTINGS.minBalanceCu, 0, 10_000, false),
    idleTimeoutSec: clampNullableNum(obj.idleTimeoutSec, DEFAULT_COLAB_SETTINGS.idleTimeoutSec, 300, 43_200, true),
    maxConcurrentSessions: clampInt(obj.maxConcurrentSessions, DEFAULT_COLAB_SETTINGS.maxConcurrentSessions, 1, 8),
    maxAttempts: clampInt(obj.maxAttempts, DEFAULT_COLAB_SETTINGS.maxAttempts, 1, 8),
    retryDelaySec: clampInt(obj.retryDelaySec, DEFAULT_COLAB_SETTINGS.retryDelaySec, 5, 300),
    maxWaitSec: clampInt(obj.maxWaitSec, DEFAULT_COLAB_SETTINGS.maxWaitSec, 60, 7200),
    onExhausted,
    usagePollActiveSec: clampInt(obj.usagePollActiveSec, DEFAULT_COLAB_SETTINGS.usagePollActiveSec, 15, 300),
    usagePollIdleSec: clampInt(obj.usagePollIdleSec, DEFAULT_COLAB_SETTINGS.usagePollIdleSec, 60, 1800),
    accelerator,
    highMem: typeof obj.highMem === 'boolean' ? obj.highMem : DEFAULT_COLAB_SETTINGS.highMem,
    minVramMib: clampInt(obj.minVramMib, DEFAULT_COLAB_SETTINGS.minVramMib, 0, 200_000),
    winddownGraceSec: clampInt(obj.winddownGraceSec, DEFAULT_COLAB_SETTINGS.winddownGraceSec, 30, 1800),
  };
}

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
  driveMounted: boolean;
  estimatedSpendCu: number;
  lastSpendTickMs: number;
  guardWarnings: string[];
  guardStopError?: string;
}

export interface StoppedSessionRecord {
  name: string;
  accountId: string;
  endpoint: string;
  hardware: string;
  gpuName?: string;
  startedAtMs: number;
  stoppedAtMs: number;
  reason: 'user' | 'cli' | 'cost_guard' | 'vanished';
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
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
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
    if (!fs.existsSync(this.ledgerFile)) {
      return { version: 1, managed: [], recentlyEnded: [], measuredRates: [] };
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.ledgerFile, 'utf8')) as Partial<LedgerDiskShape>;
      return {
        version: 1,
        managed: Array.isArray(raw.managed) ? raw.managed : [],
        recentlyEnded: Array.isArray(raw.recentlyEnded) ? raw.recentlyEnded.slice(0, 30) : [],
        measuredRates: Array.isArray(raw.measuredRates) ? raw.measuredRates : [],
      };
    } catch {
      return { version: 1, managed: [], recentlyEnded: [], measuredRates: [] };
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

  listManaged(): ManagedSessionRecord[] {
    return this.data.managed.map((m) => ({ ...m, policy: { ...m.policy }, guardWarnings: [...m.guardWarnings] }));
  }

  getManaged(nameOrEndpoint: string, accountId?: string): ManagedSessionRecord | null {
    const hit = this.data.managed.find(
      (m) =>
        (m.name === nameOrEndpoint || m.endpoint === nameOrEndpoint) &&
        (!accountId || m.accountId === accountId),
    );
    return hit ? { ...hit, policy: { ...hit.policy }, guardWarnings: [...hit.guardWarnings] } : null;
  }

  upsertManaged(rec: ManagedSessionRecord): void {
    const idx = this.data.managed.findIndex(
      (m) => (m.endpoint && m.endpoint === rec.endpoint) || (m.name === rec.name && m.accountId === rec.accountId),
    );
    if (idx >= 0) this.data.managed[idx] = rec;
    else this.data.managed.push(rec);
    this.saveLedger();
  }

  patchManaged(
    nameOrEndpoint: string,
    patch: Partial<ManagedSessionRecord>,
    accountId?: string,
  ): ManagedSessionRecord | null {
    const idx = this.data.managed.findIndex(
      (m) =>
        (m.name === nameOrEndpoint || m.endpoint === nameOrEndpoint) &&
        (!accountId || m.accountId === accountId),
    );
    if (idx < 0) return null;
    const next: ManagedSessionRecord = {
      ...this.data.managed[idx]!,
      ...patch,
      policy: patch.policy ? { ...this.data.managed[idx]!.policy, ...patch.policy } : this.data.managed[idx]!.policy,
    };
    this.data.managed[idx] = next;
    this.saveLedger();
    return { ...next };
  }

  markEnded(
    nameOrEndpoint: string,
    reason: StoppedSessionRecord['reason'],
    accountId?: string,
  ): StoppedSessionRecord | null {
    const idx = this.data.managed.findIndex(
      (m) =>
        (m.name === nameOrEndpoint || m.endpoint === nameOrEndpoint) &&
        (!accountId || m.accountId === accountId),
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
}
