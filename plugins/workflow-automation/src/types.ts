import { z } from 'zod';
import type { AutoRelayCheckpoint, AutomationJobKind, AutomationQueueItemStatus, StelaxisEvent, RelayCheckpointValidation, RunRecord, TrainingDiagnosticCode } from '@stelaxis/plugin-sdk';

export const WORKFLOW_PLUGIN_ID = 'stelaxis.workflow-automation';
export const MAX_GRID_COMBINATIONS = 12;
export const MAX_GRID_LR_ITEMS = 4;
export const MAX_GRID_RANK_ITEMS = 4;
export const MAX_GRID_STEPS_ITEMS = 3;
export const MAX_AUTO_RELAYS = 3;
export const CONSECUTIVE_FAILURE_LIMIT = 2;
export const CONSECUTIVE_FAILURE_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_TOTAL_CU_BUDGET = 50;
export const DEFAULT_MIN_BALANCE_CU = 5;

export const WebhookFormatSchema = z.enum(['auto', 'generic', 'feishu', 'dingtalk', 'discord']);
export type WebhookFormat = z.infer<typeof WebhookFormatSchema>;
export type ConcreteWebhookFormat = Exclude<WebhookFormat, 'auto'>;

export const QueueItemStatusSchema = z.enum([
  'queued', 'waiting_schedule', 'dispatching', 'running', 'cancelling', 'relay_pending', 'paused', 'completed', 'failed', 'cancelled',
]);
export type QueueItemStatus = z.infer<typeof QueueItemStatusSchema>;

export function toSdkQueueStatus(status: QueueItemStatus): AutomationQueueItemStatus {
  if (status === 'running' || status === 'dispatching' || status === 'cancelling') return 'running';
  if (status === 'paused') return 'paused';
  if (status === 'completed') return 'completed';
  if (status === 'failed' || status === 'cancelled') return 'failed';
  return 'queued';
}

export const GridParamsSchema = z.object({
  learningRate: z.number().finite().positive().optional(),
  loraRank: z.number().int().positive().optional(),
  steps: z.number().int().positive().optional(),
});
export type GridParams = z.infer<typeof GridParamsSchema>;

export const GridSweepAxesSchema = z.object({
  learningRates: z.array(z.number().finite().positive()).min(1).max(MAX_GRID_LR_ITEMS).optional(),
  loraRanks: z.array(z.number().int().positive()).min(1).max(MAX_GRID_RANK_ITEMS).optional(),
  stepsList: z.array(z.number().int().positive()).min(1).max(MAX_GRID_STEPS_ITEMS).optional(),
});
export type GridSweepAxes = z.infer<typeof GridSweepAxesSchema>;

export const GridSweepRequestSchema = z.object({
  batchName: z.string().trim().min(1).max(80).optional(),
  baseJobSpec: z.record(z.unknown()),
  axes: GridSweepAxesSchema,
  maxCombinations: z
    .number().int().positive()
    .max(MAX_GRID_COMBINATIONS, `网格实验组合数硬上限为 ${MAX_GRID_COMBINATIONS}，禁止超出`)
    .default(MAX_GRID_COMBINATIONS),
  maxTotalCuBudget: z.number().finite().positive().optional(),
  estimatedCuPerJob: z.number().finite().nonnegative().optional(),
  scheduleAt: z.number().int().positive().nullable().optional(),
  autoRelayOnDisconnect: z.boolean().optional(),
  autoSwitchAccountOnLowCu: z.boolean().optional(),
  notifyOnFinish: z.boolean().optional(),
});
export type GridSweepRequest = z.infer<typeof GridSweepRequestSchema>;

export const EnqueueJobInputSchema = z.object({
  kind: z.enum(['train_single', 'train_resume', 'train_grid_sweep']).default('train_single'),
  title: z.string().trim().min(1, '任务标题不能为空').max(120),
  payload: z.record(z.unknown()).default({}),
  scheduleAt: z.number().int().positive().nullable().optional(),
  autoRelayOnDisconnect: z.boolean().optional(),
  autoSwitchAccountOnLowCu: z.boolean().optional(),
  notifyOnFinish: z.boolean().optional(),
  estimatedCu: z.number().finite().nonnegative().optional(),
  batchId: z.string().trim().min(1).nullable().optional(),
  gridParams: GridParamsSchema.nullable().optional(),
});
export type EnqueueJobInput = z.infer<typeof EnqueueJobInputSchema> & { relayCheckpoint?: AutoRelayCheckpoint };

export const PauseQueueInputSchema = z.object({ reason: z.string().trim().max(240).optional() });
export const ResumeQueueInputSchema = z.object({ resetCircuitBreaker: z.boolean().optional() });
export const CancelQueueItemInputSchema = z.object({
  reason: z.string().trim().max(240).optional(),
  stopSession: z.boolean().optional(),
  confirmNotAccepted: z.boolean().optional(),
});

export const NotifyTestRequestSchema = z.object({
  webhookUrl: z.string().max(1024).optional(),
  webhookSecret: z.string().max(512).optional(),
  webhookFormat: WebhookFormatSchema.optional(),
  title: z.string().trim().min(1).max(120).optional(),
  body: z.string().trim().min(1).max(600).optional(),
});
export type NotifyTestRequest = z.infer<typeof NotifyTestRequestSchema>;

export interface GridExpandedItem {
  index: number; title: string; learningRate: number; loraRank: number; steps: number;
  payload: Record<string, unknown>; estimatedCu: number;
}

export interface GridPreviewResult {
  batchId: string; batchName: string; totalCombinations: number; effectiveMaxCombinations: number;
  estimatedTotalCu: number; exceedsCuBudget: boolean; maxTotalCuBudget: number | null;
  items: GridExpandedItem[];
}

export interface GridExperimentBatch {
  id: string; name: string; createdAt: number; itemIds: string[];
  totalCombinations: number; maxTotalCuBudget: number | null; estimatedTotalCu: number;
}

export interface QueueItemResultMetrics {
  finalLoss?: number | null; finalStep?: number | null; totalSteps?: number | null;
  durationSec?: number | null; samplePreviewUrl?: string | null; spentCu?: number;
  localOutputPath?: string | null; driveOutputPath?: string | null;
  diagnosticCode?: TrainingDiagnosticCode;
}

export interface WorkflowQueueItem {
  id: string;
  kind: AutomationJobKind;
  title: string;
  status: QueueItemStatus;
  payload: Record<string, unknown>;
  batchId: string | null;
  priority: number;
  scheduleAt: number | null;
  autoRelayOnDisconnect: boolean;
  autoSwitchAccountOnLowCu: boolean;
  notifyOnFinish: boolean;
  relayCount: number;
  maxAutoRelays: number;
  latestCheckpointPath: string | null;
  relayCheckpoint?: AutoRelayCheckpoint | null;
  activeRunId: string | null;
  activeDispatchKey: string | null;
  pendingDispatchKey: string | null;
  runHistoryIds: string[];
  handledTerminalRunIds: string[];
  settledRunIds: string[];
  cancelRequested: boolean;
  cancelRequestStatus?: 'pending' | 'accepted' | 'failed';
  userCancelled: boolean;
  lastError: string | null;
  blockedReason: string | null;
  estimatedCu: number;
  spentCu: number;
  gridParams: GridParams | null;
  metrics: QueueItemResultMetrics;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface FailureRecord {
  reason: string; normalizedReason: string; at: number; queueId: string;
}

export interface CircuitBreakerState {
  tripped: boolean; reason: string | null; trippedAt: number | null; recentFailures: FailureRecord[];
}

export interface PersistedWorkflowState {
  version: 1;
  paused: boolean;
  pauseReason: string | null;
  totalSpentCu: number;
  circuitBreaker: CircuitBreakerState;
  items: WorkflowQueueItem[];
  batches: GridExperimentBatch[];
  updatedAt: number;
}

export interface WorkflowSettings {
  webhookUrl: string;
  webhookSecret: string;
  webhookFormat: WebhookFormat;
  maxTotalCuBudget: number;
  minBalanceCu: number;
  defaultAutoRelay: boolean;
}

export interface GridComparisonRow {
  queueId: string; batchId: string; title: string; status: QueueItemStatus;
  learningRate: number | null; loraRank: number | null; steps: number | null;
  finalLoss: number | null; durationSec: number | null; samplePreviewUrl: string | null;
  diagnosticCode?: TrainingDiagnosticCode;
  runId: string | null; spentCu: number;
}

export interface WorkflowQueueCounts {
  running: number; queued: number; paused: number; completed: number;
  failed: number; cancelled: number; total: number;
}

export interface WorkflowDatasetOption {
  id: string;
  name: string;
  fileCount: number;
  totalBytes: number;
  providerId: string;
}

export interface WorkflowCapabilitiesStatus {
  computeAvailable: boolean; computeProviderIds: string[]; computeNote: string | null;
  trainingAvailable: boolean; trainingEngineIds: string[]; trainingNote: string | null;
}

export interface WorkflowStateSnapshot {
  paused: boolean;
  pauseReason: string | null;
  totalSpentCu: number;
  maxTotalCuBudget: number;
  minBalanceCu: number;
  defaultAutoRelay: boolean;
  webhookConfigured: boolean;
  webhookFormat: WebhookFormat;
  circuitBreaker: CircuitBreakerState;
  counts: WorkflowQueueCounts;
  capabilities: WorkflowCapabilitiesStatus;
  items: WorkflowQueueItem[];
  batches: GridExperimentBatch[];
  comparisons: GridComparisonRow[];
  updatedAt: number;
}

export type NotificationLevel = 'info' | 'success' | 'warning' | 'error';
export type NotificationEventType =
  | 'job_completed' | 'job_failed' | 'job_relayed' | 'queue_paused' | 'circuit_breaker' | 'budget_reached' | 'test';

export interface WorkflowNotificationEvent {
  level: NotificationLevel; title: string; body: string;
  eventType?: NotificationEventType;
  metadata?: Record<string, string | number | boolean | null>;
  timestamp?: number;
}

export interface WebhookTransportRequest {
  url: string; method: 'POST'; headers: Record<string, string>; body: string; timeoutMs: number;
}

export interface WebhookTransportResponse {
  ok: boolean; status: number; statusText?: string;
}

export type WebhookTransport = (req: WebhookTransportRequest) => Promise<WebhookTransportResponse>;
export interface WebhookValidationResult { ok: boolean; normalizedUrl?: string; error?: string; }

export interface NotifySendResult {
  desktopEmitted: boolean; webhookAttempted: boolean; webhookOk: boolean;
  webhookFormat?: ConcreteWebhookFormat; error?: string;
}

export interface WorkflowNotifierOptions {
  emitEvent: (event: StelaxisEvent) => void;
  getSettings: () => Pick<WorkflowSettings, 'webhookUrl' | 'webhookSecret' | 'webhookFormat'>;
  transport?: WebhookTransport;
  allowDefaultFetch?: boolean;
}

export interface WorkflowNotifierPort {
  notify(
    event: WorkflowNotificationEvent,
    override?: Partial<Pick<WorkflowSettings, 'webhookUrl' | 'webhookSecret' | 'webhookFormat'>>,
  ): Promise<NotifySendResult>;
  validateWebhookUrl(rawUrl: string): WebhookValidationResult;
  redactSensitiveText(text: string, extraSecrets?: readonly string[]): string;
}

export interface TrainingReadinessResult { available: boolean; reason?: string; }
export interface DispatchJobContext {
  item: WorkflowQueueItem; attempt: number; idempotencyKey: string; resumeCheckpointPath?: string; accountId?: string;
  signal?: AbortSignal;
}
export interface DispatchJobResult {
  runId: string; accepted?: boolean; deduplicated?: boolean; estimatedCu?: number; error?: string;
}
export interface CancelJobResult { accepted: boolean; error?: string; }

export interface WorkflowJobExecutor {
  verifyRelayCheckpoint?(item: WorkflowQueueItem, checkpoint: AutoRelayCheckpoint): RelayCheckpointValidation | undefined;
  checkTrainingReady(item: WorkflowQueueItem): Promise<TrainingReadinessResult> | TrainingReadinessResult;
  dispatchJob(ctx: DispatchJobContext): Promise<DispatchJobResult>;
  cancelJob?(runId: string, opts?: { stopSession?: boolean }): Promise<CancelJobResult>;
  getRun?(runId: string): Promise<RunRecord | null> | RunRecord | null;
  findRunByIdempotencyKey?(key: string): Promise<RunRecord | null> | RunRecord | null;
}
