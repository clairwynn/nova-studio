import type { GpuTier, ModelAssetSource, RunRecord } from '@stelaxis/plugin-sdk';
import { parseDeliverySelection, type ComfyLinkedSelection } from '../comfySelectionTypes.js';
import { normalizeComfyFallbacks } from '../fallbackTiers.js';
import {
  makeIdempotencyKey,
  type ComfyCustomNodeSpec,
  type ComfyLaunchPayload,
  type ComfyMetaResponse,
  type RecentTrainedLora,
  type RetryableComfyRunSummary,
} from './comfyTypes.js';

const VALID_GPU_TIER_SET: ReadonlySet<string> = new Set([
  'T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1', 'CPU',
]);

const readNonEmptyString = (obj: Record<string, unknown>, key: string): string | undefined => {
  const val = obj[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
};

const readStringArray = (val: unknown): string[] | undefined =>
  Array.isArray(val) && val.every((item) => typeof item === 'string') ? [...val] : undefined;

export function makeFreshIdempotencyKey(...avoid: (string | undefined)[]): string {
  const blocked = new Set(avoid.filter((k): k is string => Boolean(k?.trim())).map((k) => k.trim()));
  for (let i = 0; i < 8; i += 1) {
    const candidate = makeIdempotencyKey();
    if (!blocked.has(candidate)) return candidate;
  }
  return `${makeIdempotencyKey()}-${Math.random().toString(36).slice(2, 6)}`;
}

export function resolveRunReadyUrl(run: RunRecord | null | undefined): string | null {
  if (!run || run.status !== 'running') return null;
  const url = typeof run.metrics.forwardUrl === 'string' ? run.metrics.forwardUrl.trim() : '';
  return url || null;
}

export function isPendingOutcomeMessage(message: string | undefined): boolean {
  if (!message) return false;
  return /待核|受理状态不明|挂起|pending_verification|未核实归属|无法查询远端分配/i.test(message);
}

export function collectMetaPendingCount(meta: ComfyMetaResponse | null): number {
  if (!meta) return 0;
  if (Array.isArray(meta.pendingAllocations) && meta.pendingAllocations.length > 0) {
    return meta.pendingAllocations.length;
  }
  let count = 0;
  for (const prov of meta.providers ?? []) {
    count += prov.pendingAllocations?.length ?? 0;
  }
  return count;
}

export function mergeDeliveredTrainedLoras(
  prev: RecentTrainedLora[],
  ev: { runId: string; jobName: string; loraFiles: string[]; comfyImported: boolean },
): RecentTrainedLora[] {
  const incoming: RecentTrainedLora[] = ev.loraFiles.map((file) => {
    const norm = file.replace(/\\/g, '/');
    return {
      runId: ev.runId,
      jobName: ev.jobName,
      relPath: norm,
      fileName: norm.split('/').pop() || norm,
      comfyImported: ev.comfyImported,
      deliveredAt: Date.now(),
    };
  });
  if (incoming.length === 0) return prev;
  const seen = new Set(incoming.map((x) => x.relPath));
  return [...incoming, ...prev.filter((x) => !seen.has(x.relPath))].slice(0, 20);
}

export function extractLaunchPayloadFromConfig(opts: {
  config: Record<string, unknown> | undefined;
  providerId?: string;
  sessionName?: string;
  sessionHardware?: string;
  localPort?: number;
  idempotencyKey?: string;
}): ComfyLaunchPayload {
  const cfg = opts.config && typeof opts.config === 'object' ? opts.config : {};
  const rawHw = readNonEmptyString(cfg, 'hardware') ?? opts.sessionHardware;
  const hardware: GpuTier = rawHw && VALID_GPU_TIER_SET.has(rawHw) ? (rawHw as GpuTier) : 'L4';
  const rawFallbacks = readStringArray(cfg.fallbackTiers)?.filter((t): t is GpuTier => VALID_GPU_TIER_SET.has(t));
  const fallbackTiers = normalizeComfyFallbacks(hardware, rawFallbacks);
  const rawPort = typeof cfg.localPort === 'number' ? cfg.localPort : opts.localPort;
  const localPort =
    typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535
      ? rawPort
      : 8188;
  const rawSyncWf = cfg.syncWorkflows;
  const syncWorkflows = typeof rawSyncWf === 'boolean' ? rawSyncWf : readStringArray(rawSyncWf);
  const syncLocalLoras = readStringArray(cfg.syncLocalLoras) ?? readStringArray(cfg.syncLoras);
  const customNodes = Array.isArray(cfg.customNodes) ? (cfg.customNodes as ComfyCustomNodeSpec[]) : undefined;
  const cloudModelAssets = Array.isArray(cfg.cloudModelAssets)
    ? (cfg.cloudModelAssets as ModelAssetSource[])
    : undefined;
  const reuseSession = opts.sessionName || readNonEmptyString(cfg, 'reuseSession') || undefined;
  const idempotencyKey = opts.idempotencyKey?.trim() || readNonEmptyString(cfg, 'idempotencyKey');
  const deliverySelection = parseDeliverySelection(cfg.deliverySelection);
  const storageFavorite = readNonEmptyString(cfg, 'storageFavorite');
  const storageFavoriteIdentity = readNonEmptyString(cfg, 'storageFavoriteIdentity');
  const options = cfg.__comfyOptions;
  const localModelIds = options && typeof options === 'object' && 'localModelIds' in options
    ? readStringArray(options.localModelIds) : undefined;
  return {
    ...(deliverySelection ? { deliverySelection } : {}),
    ...(storageFavorite ? { storageFavorite } : {}),
    ...(storageFavoriteIdentity ? { storageFavoriteIdentity } : {}),
    ...(localModelIds?.length ? {localModelIds} : {}),
    providerId: readNonEmptyString(cfg, 'providerId') ?? (opts.providerId || undefined),
    hardware,
    ...(fallbackTiers.length ? { fallbackTiers } : {}),
    reuseSession,
    ...(cfg.requireVisibleSession === true ? { requireVisibleSession: true } : {}),
    presetId: readNonEmptyString(cfg, 'presetId') ?? 'standard-image',
    localPort,
    customNodes,
    syncWorkflows,
    syncLocalLoras,
    cloudModelAssets,
    useDrive: typeof cfg.useDrive === 'boolean' ? cfg.useDrive : undefined,
    driveSubdir: readNonEmptyString(cfg, 'driveSubdir'),
    idempotencyKey,
  };
}

export function extractLaunchPayloadFromRun(run: RunRecord | null | undefined): ComfyLaunchPayload | null {
  if (!run) return null;
  return extractLaunchPayloadFromConfig({
    config: run.config,
    providerId: run.providerId,
    sessionName: run.session?.name,
    sessionHardware: run.session?.hardware,
    localPort: run.metrics.localPort,
  });
}

export function extractLaunchPayloadFromSummary(
  summary: RetryableComfyRunSummary | null | undefined,
): ComfyLaunchPayload | null {
  if (!summary) return null;
  return extractLaunchPayloadFromConfig({
    config: summary.config,
    providerId: summary.providerId,
    sessionName: summary.sessionName,
    localPort: summary.localPort,
    idempotencyKey: summary.idempotencyKey,
  });
}

export function buildStartLaunchPayload(opts: {
  meta: ComfyMetaResponse | null;
  providerId: string;
  hardware: GpuTier;
  fallbackTiers?: GpuTier[];
  reuseSession: string;
  presetId: string;
  localPort: number;
  customNodes: ComfyCustomNodeSpec[];
  selectedWorkflows: string[];
  selectedLoras: string[];
  cloudAssets: ModelAssetSource[];
  useDrive: boolean;
  driveSubdir: string;
  avoidKeys: (string | undefined)[];
  links?: ComfyLinkedSelection;
}): ComfyLaunchPayload {
  const curProv = (opts.meta?.providers ?? []).find((p) => p.id === opts.providerId) ?? opts.meta?.providers?.[0];
  const reuse = opts.reuseSession.trim();
  const fallbackTiers = reuse ? [] : normalizeComfyFallbacks(opts.hardware, opts.fallbackTiers);
  return {
    ...opts.links,
    providerId: opts.providerId || undefined,
    hardware: opts.hardware,
    ...(fallbackTiers.length ? { fallbackTiers } : {}),
    reuseSession: reuse || undefined,
    ...(reuse ? { requireVisibleSession: true } : {}),
    presetId: opts.presetId,
    localPort: opts.localPort,
    customNodes: opts.presetId === 'custom' ? opts.customNodes : undefined,
    syncWorkflows: opts.selectedWorkflows.length > 0 ? opts.selectedWorkflows : false,
    syncLocalLoras: opts.selectedLoras,
    cloudModelAssets: opts.meta?.hasStorageCloud && opts.cloudAssets.length > 0 ? opts.cloudAssets : undefined,
    useDrive: Boolean(opts.useDrive && curProv?.supportsStorageMount),
    driveSubdir: opts.driveSubdir.trim() || 'stelaxis',
    idempotencyKey: makeFreshIdempotencyKey(...opts.avoidKeys),
  };
}

export function buildRetryLaunchPayload(opts: {
  activeRun: RunRecord | null;
  lastPayload: ComfyLaunchPayload | null;
  retryableSummary?: RetryableComfyRunSummary | null;
  fallback: {
    providerId: string;
    hardware: GpuTier;
    fallbackTiers?: GpuTier[];
    reuseSession: string;
    presetId: string;
    localPort: string;
    customNodes: ComfyCustomNodeSpec[];
    selectedWorkflows: string[];
    selectedLoras: string[];
    useDrive: boolean;
    driveSubdir: string;
  };
}): ComfyLaunchPayload {
  const fromRun = extractLaunchPayloadFromRun(opts.activeRun);
  const matchingSummary =
    opts.retryableSummary && (!opts.activeRun || opts.retryableSummary.runId === opts.activeRun.id)
      ? extractLaunchPayloadFromSummary(opts.retryableSummary)
      : null;
  const persisted = fromRun?.idempotencyKey
    ? fromRun
    : (matchingSummary?.idempotencyKey ? matchingSummary : fromRun ?? matchingSummary);
  const last = opts.lastPayload;
  const sameIdentity = Boolean(
    last?.idempotencyKey &&
    (!persisted?.idempotencyKey || last.idempotencyKey === persisted.idempotencyKey),
  );
  const base = (sameIdentity ? last : null) ?? persisted ?? last;
  const idempotencyKey =
    (sameIdentity ? last?.idempotencyKey : undefined) ||
    persisted?.idempotencyKey ||
    last?.idempotencyKey ||
    undefined;
  const reuseSession =
    opts.activeRun?.session?.name ||
    base?.reuseSession ||
    opts.fallback.reuseSession.trim() ||
    undefined;
  if (base) return { ...base, reuseSession, idempotencyKey };
  const parsedPort = opts.activeRun?.metrics.localPort ?? Number(opts.fallback.localPort);
  const retryFallbacks = reuseSession ? [] : normalizeComfyFallbacks(opts.fallback.hardware, opts.fallback.fallbackTiers);
  return {
    providerId: opts.activeRun?.providerId || opts.fallback.providerId || undefined,
    hardware: opts.fallback.hardware,
    ...(retryFallbacks.length ? { fallbackTiers: retryFallbacks } : {}),
    reuseSession,
    presetId: opts.fallback.presetId,
    localPort: Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535 ? parsedPort : 8188,
    customNodes: opts.fallback.presetId === 'custom' ? opts.fallback.customNodes : undefined,
    syncWorkflows: opts.fallback.selectedWorkflows.length > 0 ? opts.fallback.selectedWorkflows : false,
    syncLocalLoras: opts.fallback.selectedLoras,
    useDrive: opts.fallback.useDrive,
    driveSubdir: opts.fallback.driveSubdir.trim() || 'stelaxis',
    idempotencyKey,
  };
}
