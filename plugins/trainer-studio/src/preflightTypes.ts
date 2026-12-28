import type {
  CloudDownloadProgress,
  CloudDownloadStage,
  PreflightCheckId,
  PreflightCheckItem,
  PreflightCheckSeverity,
  PreflightReport,
  RunRecord,
} from '@stelaxis/plugin-sdk';

export type {
  CloudDownloadProgress,
  CloudDownloadStage,
  PreflightCheckId,
  PreflightCheckItem,
  PreflightCheckSeverity,
  PreflightReport,
};

export const SMOKE_RESULT_PREFIX = '__STELAXIS_SMOKE_RESULT__';
export const INTERNAL_SMOKE_PROBE_ID_KEY = '__stelaxisSmokeProbeId';

export type PreflightActionKind =
  | 'open_settings_hf'
  | 'open_settings_civitai'
  | 'open_dataset'
  | 'apply_autofix'
  | 'open_plugins'
  | 'switch_gpu'
  | 'disable_smoke';

export interface PreflightActionHint {
  kind: PreflightActionKind;
  label: string;
  route?: string;
  autoFixPatch?: Record<string, unknown>;
}

export type TrainerPreflightCheckPhase = 'pre_acquire' | 'post_acquire' | 'smoke';

export type TrainerPreflightReportPhase = 'pre_acquire' | 'post_acquire' | 'full';

export interface TrainerPreflightCheckItem extends PreflightCheckItem {
  id: PreflightCheckId;
  phase: TrainerPreflightCheckPhase;
  code?: string;
  action?: PreflightActionHint;
  metrics?: Record<string, number | string | boolean>;
}

export type SmokeCompletionKind = 'one_step_train' | 'env_check' | 'unsupported';

export type SmokeCompletionStatus = 'ok' | 'error' | 'unsupported';

export type SmokePeakVramSource =
  | 'cuda_max_memory'
  | 'nvidia_smi_compute'
  | 'measured_telemetry'
  | 'total_memory'
  | 'unknown';

export type SmokeStepEvidenceSource =
  | 'pytorch_hooks'
  | 'ai_toolkit_hooks'
  | 'ai_toolkit_and_pytorch_hooks'
  | 'controlled_script';

export interface SmokeCompletionRecord {
  version: 1;
  kind: SmokeCompletionKind;
  status: SmokeCompletionStatus;
  engine: string;
  runId: string;
  probeId: string;
  cuda: boolean;
  executedSteps: number;
  startStep?: number;
  endStep?: number;
  totalSteps?: number;
  forwardSteps?: number;
  backwardSteps?: number;
  optimizerSteps?: number;
  stepEvidenceSource?: SmokeStepEvidenceSource;
  peakVramGb?: number;
  peakVramSource?: SmokePeakVramSource;
  stepDurationSec?: number;
  isolatedOutputDir?: string;
  savedCheckpoints?: number;
  reason?: string;
  missingModule?: string;
}

export interface SmokeTestResult {
  ok: boolean;
  executed: boolean;
  skippedReason?: string;
  executedSteps?: number;
  startStep?: number;
  endStep?: number;
  totalSteps?: number;
  stepEvidenceSource?: SmokeStepEvidenceSource;
  probeId?: string;
  unsupported?: boolean;
  code?: string;
  peakVramGb?: number;
  peakVramSource?: SmokePeakVramSource;
  stepDurationSec?: number;
  isolatedOutputDir?: string;
  oomDetected?: boolean;
  importError?: boolean;
  slowWarning?: boolean;
  detail: string;
  action?: PreflightActionHint;
  autoFixPatch?: Record<string, unknown>;
}

export interface AssetPrepSummary {
  ok: boolean;
  skipped?: boolean;
  skippedReason?: string;
  resolvedPaths: Record<string, string>;
  cacheHits: number;
  totalAssets: number;
  downloadedBytes: number;
  totalBytes: number;
  elapsedMs: number;
  speedBytesPerSec?: number;
  error?: string;
}

export type DownloadBannerStage =
  | 'idle'
  | 'checking_cache'
  | 'downloading'
  | 'verifying'
  | 'linking'
  | 'done'
  | 'skipped'
  | 'failed';

export interface DownloadBannerState {
  stage: DownloadBannerStage;
  cacheHit: boolean;
  cacheHits: number;
  totalAssets: number;
  downloadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  elapsedMs: number;
  currentRole?: string;
  currentSource?: string;
  summaryText: string;
}

export interface PreflightDiskSummary {
  localFreeBytes?: number;
  remoteFreeBytes?: number;
  requiredRemoteBytes: number;
}

export interface TrainerPreflightReport extends PreflightReport {
  checks: TrainerPreflightCheckItem[];
  phase: TrainerPreflightReportPhase;
  blockingCheck?: TrainerPreflightCheckItem | null;
  autoFixPatch?: Record<string, unknown>;
  smokeSummary?: SmokeTestResult;
  diskSummary?: PreflightDiskSummary;
  assetBytesTotal: number;
  checkedAt: number;
}

export interface PreflightRouteResponse {
  ok: boolean;
  report: TrainerPreflightReport;
  preflightReport?: TrainerPreflightReport;
  blockingCheck?: TrainerPreflightCheckItem | null;
  autoFixPatch?: Record<string, unknown>;
  error?: string;
}

export type TrainerPreflightRunMetrics = RunRecord['metrics'] & {
  preflightReport?: TrainerPreflightReport | null;
  preflightAction?: PreflightActionHint | null;
  downloadSummary?: DownloadBannerState | null;
  smokeSummary?: SmokeTestResult | null;
  gpuVramGb?: number;
  vramUsedGb?: number;
  lr?: number;
  latestCheckpoint?: string;
  oomDetected?: boolean;
  gracefulStopRequested?: boolean;
};
