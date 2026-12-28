import type { CachedModelEntry, GpuTier, ModelAssetSource, RunRecord, RunStatus } from '@stelaxis/plugin-sdk';

import type { ComfyLinkedSelection } from '../comfySelectionTypes.js';

export interface ComfyCustomNodeSpec {
  name: string;
  repoUrl: string;
  ref: string;
  installRequirements?: boolean;
}

export interface ComfyPreset {
  id: string;
  name: string;
  description: string;
  isBuiltin: boolean;
  recommendedHardware: GpuTier;
  comfyRef?: string;
  customNodes: ComfyCustomNodeSpec[];
  recommendedCloudAssets?: ModelAssetSource[];
  extraPipPackages?: string[];
}

export interface LocalWorkflowEntry {
  relPath: string;
  name: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface LocalLoraEntry {
  relPath: string;
  name: string;
  sizeBytes: number;
  sizeMb: number;
  source: 'output' | 'comfy_local';
  mtimeMs: number;
}

export interface RecentTrainedLora {
  runId: string;
  jobName: string;
  relPath: string;
  fileName: string;
  comfyImported: boolean;
  deliveredAt: number;
  index?: number;
  primary?: boolean;
}

export interface ProviderSessionSummary {
  name: string;
  hardware: string;
  gpuName?: string;
  status: string;
  accountEmail?: string;
  endpoint?: string;
}

export interface PendingAllocationSummary {
  id?: string;
  accountId?: string;
  idempotencyKey?: string;
  sessionName: string;
  hardware: string;
  endpoint: string | null;
  reason?: string;
  detail?: string;
  updatedAtMs?: number;
  providerId?: string;
}

export interface RetryableComfyRunSummary {
  runId: string;
  status: 'failed' | 'stopped';
  providerId: string;
  idempotencyKey?: string;
  sessionName?: string;
  localPort: number;
  message?: string;
  pendingVerification: boolean;
  config: Record<string, unknown>;
}

export interface ComfyProviderSummary {
  id: string;
  displayName: string;
  supportsStorageMount: boolean;
  supportsDirTransfer: boolean;
  sessions: ProviderSessionSummary[];
  pendingAllocations?: PendingAllocationSummary[];
}

export interface ComfyMetaResponse {
  desktopExe: string;
  desktopExists: boolean;
  workflowsDir: string;
  workflows: LocalWorkflowEntry[];
  workflowCount: number;
  localLorasDir: string;
  loras: LocalLoraEntry[];
  recentTrainedLoras: RecentTrainedLora[];
  hasComputeProvider: boolean;
  providers: ComfyProviderSummary[];
  hasStorageCloud: boolean;
  hasTrainerWorkload?: boolean;
  storageProviders: { id: string; displayName: string }[];
  cachedCloudModels: CachedModelEntry[];
  defaultPort: number;
  pendingAllocations?: PendingAllocationSummary[];
  latestRetryableRun?: RetryableComfyRunSummary | null;
}

export interface StopComfyResponse {
  ok: boolean;
  runId?: string;
  activeRunId?: string;
  stopSession?: boolean;
  released?: boolean;
  tunnelClosed?: boolean;
  sessionPreserved?: boolean;
  stale?: boolean;
  invalidTarget?: boolean;
  sessionName?: string;
  error?: string;
}

export interface RestartComfyResponse {
  ok: boolean;
  runId?: string;
  activeRunId?: string;
  localUrl?: string;
  sessionName?: string;
  sessionPreserved?: boolean;
  stale?: boolean;
  invalidTarget?: boolean;
  error?: string;
}

export interface ComfyRunMetricsWithTunnelPending {
  tunnelClosePending?: boolean;
}

export function isTunnelClosePendingRun(
  run: Pick<RunRecord, 'status' | 'session' | 'metrics'> | null | undefined,
): boolean {
  if (!run || run.status !== 'failed' || run.session) return false;
  return (run.metrics as ComfyRunMetricsWithTunnelPending | undefined)?.tunnelClosePending === true;
}

export interface PortCheckResponse {
  ok?: boolean;
  port: number;
  valid: boolean;
  occupied: boolean;
  available: boolean;
  suggestedPort: number | null;
  managedByComfy: boolean;
  error?: string;
}

export interface ComfyLaunchPayload extends ComfyLinkedSelection {
  providerId?: string;
  hardware: GpuTier;
  reuseSession?: string;
  requireVisibleSession?: boolean;
  presetId: string;
  localPort: number;
  customNodes?: ComfyCustomNodeSpec[];
  syncWorkflows?: boolean | string[];
  syncLocalLoras?: string[];
  cloudModelAssets?: ModelAssetSource[];
  useDrive?: boolean;
  driveSubdir?: string;
  idempotencyKey?: string;
}

export interface CloudModelOption {
  id: string;
  label: string;
  hint: string;
  cached?: boolean;
  asset: ModelAssetSource;
}

export const ACTIVE_COMFY_STATUSES: ReadonlySet<RunStatus> = new Set([
  'preflight', 'downloading', 'grabbing', 'mounting', 'awaiting_auth',
  'uploading', 'installing', 'running', 'finishing', 'cancelling',
]);

export function isActiveComfyStatus(status: RunStatus): boolean {
  return ACTIVE_COMFY_STATUSES.has(status);
}

export const GPU_TIER_OPTIONS: readonly { value: GpuTier; label: string }[] = [
  { value: 'L4', label: 'L4 · 22.5 GB' }, { value: 'T4', label: 'T4 · 15 GB' },
  { value: 'G4', label: 'G4 · 96 GB' }, { value: 'A100', label: 'A100 · 40 / 80 GB' },
  { value: 'H100', label: 'H100 · 80 GB' },
];

export const STAGE_LABELS: Record<string, string> = {
  preflight: '预检环境', grabbing: '申请云卡', mounting: '挂载存储', awaiting_auth: '等待授权',
  downloading: '拉取底模', installing: '部署节点', uploading: '同步资产', running: '已就绪',
  finishing: '正在收尾', cancelling: '正在停止', failed: '部署失败', stopped: '已停止',
};

export const BUILTIN_CLOUD_MODELS: readonly CloudModelOption[] = [
  {
    id: 'hf:flux1-schnell',
    label: 'FLUX.1-schnell',
    hint: 'diffusion_models',
    asset: {
      role: 'transformer',
      sourceType: 'huggingface',
      repoOrUrl: 'black-forest-labs/FLUX.1-schnell',
      revision: 'main',
      filename: 'flux1-schnell.safetensors',
      targetSubdir: 'diffusion_models',
      requiresAuth: false,
    },
  },
  {
    id: 'hf:sdxl-base-1.0',
    label: 'SDXL Base 1.0',
    hint: 'checkpoints',
    asset: {
      role: 'unet',
      sourceType: 'huggingface',
      repoOrUrl: 'stabilityai/stable-diffusion-xl-base-1.0',
      revision: 'main',
      filename: 'sd_xl_base_1.0.safetensors',
      targetSubdir: 'checkpoints',
      requiresAuth: false,
    },
  },
];

export function validateLocalPortInput(raw: string): { ok: boolean; port: number | null; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    return { ok: false, port: null, error: '请输入 1024–65535 的整数端口' };
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return { ok: false, port, error: '端口需在 1024–65535 之间' };
  }
  if (port === 8080) {
    return { ok: false, port, error: '8080 为系统保留端口，请更换其他端口' };
  }
  return { ok: true, port };
}

export function buildCloudModelOptions(
  preset: ComfyPreset | null,
  cachedModels: CachedModelEntry[],
): CloudModelOption[] {
  const map = new Map<string, CloudModelOption>();
  const add = (opt: CloudModelOption) => {
    const key = `${opt.asset.repoOrUrl}::${opt.asset.filename ?? ''}`.toLowerCase();
    if (!map.has(key)) map.set(key, opt);
  };
  for (const a of preset?.recommendedCloudAssets ?? []) {
    add({
      id: `preset:${a.repoOrUrl}:${a.filename ?? a.role}`,
      label: a.filename || a.repoOrUrl.split('/').pop() || a.repoOrUrl,
      hint: a.targetSubdir || a.role,
      asset: a,
    });
  }
  for (const c of cachedModels) {
    const sizeGb = c.sizeBytes > 0 ? `${(c.sizeBytes / (1024 ** 3)).toFixed(1)} GB` : '已缓存';
    add({
      id: `cache:${c.key}`,
      label: c.repoOrUrl.split('/').pop() || c.repoOrUrl,
      hint: sizeGb,
      cached: true,
      asset: {
        role: 'transformer',
        sourceType: c.repoOrUrl.startsWith('https://') ? 'direct_url' : 'huggingface',
        repoOrUrl: c.repoOrUrl,
        revision: 'main',
        targetSubdir: 'checkpoints',
        requiresAuth: false,
      },
    });
  }
  for (const item of BUILTIN_CLOUD_MODELS) {
    add(item);
  }
  return [...map.values()];
}

export function makeIdempotencyKey(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `comfy-${Date.now().toString(36)}-${rand}`;
}
