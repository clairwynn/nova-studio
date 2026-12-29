import crypto from 'node:crypto';
import {TrainingHandoffSchema} from '@stelaxis/plugin-sdk';
import {PipelineSchema} from './pipelineSchema.js';
import {guardQueueData} from './queuePolicy.js';
import { AutoRelayCheckpointSchema, isTrainingDiagnosticCode, type AutoRelayCheckpoint, type TrainingDiagnosticCode, type PluginContext, type RunRecord } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import {
  GridParamsSchema,
  MAX_AUTO_RELAYS,
  QueueItemStatusSchema,
  type EnqueueJobInput,
  type PersistedWorkflowState,
  type TrainingReadinessResult,
  type WorkflowDatasetOption,
  type WorkflowQueueItem,
} from './types.js';

const QueueMetricsSchema = z.object({
  fact:z.string().optional(),reportedCu:z.number().nonnegative().optional(),
  finalLoss: z.number().nullable().optional(),
  finalStep: z.number().nullable().optional(),
  totalSteps: z.number().nullable().optional(),
  durationSec: z.number().nullable().optional(),
  samplePreviewUrl: z.string().nullable().optional(),
  spentCu: z.number().nonnegative().optional(),
  localOutputPath: z.string().nullable().optional(),
  driveOutputPath: z.string().nullable().optional(),
  diagnosticCode: z.custom<TrainingDiagnosticCode>(isTrainingDiagnosticCode).optional().catch(undefined),
});

export const WorkflowQueueItemSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['train_single','train_resume','train_grid_sweep','train_pipeline']),
  capacityRetries:z.number().int().nonnegative().optional(),
  pipeline: PipelineSchema.optional(),manualPause:z.boolean().optional(),retryCount:z.number().int().nonnegative().optional(),
  lastCheckpointStep:z.number().int().nonnegative().optional(),verifiedCheckpoint:AutoRelayCheckpointSchema.optional(),
  handoff:TrainingHandoffSchema.optional(),
  title: z.string().min(1),
  status: QueueItemStatusSchema,
  payload: z.record(z.unknown()),
  batchId: z.string().nullable(),
  priority: z.number().int(),
  scheduleAt: z.number().int().positive().nullable(),
  autoRelayOnDisconnect: z.boolean(),
  autoSwitchAccountOnLowCu: z.boolean(),
  notifyOnFinish: z.boolean(),
  relayCount: z.number().int().min(0),
  maxAutoRelays: z.number().int().min(0).max(MAX_AUTO_RELAYS),
  latestCheckpointPath: z.string().nullable(),
  relayCheckpoint: AutoRelayCheckpointSchema.nullable().default(null).catch(null),
  activeRunId: z.string().nullable(),
  activeDispatchKey: z.string().nullable().default(null),
  pendingDispatchKey: z.string().nullable().default(null),
  runHistoryIds: z.array(z.string()),
  handledTerminalRunIds: z.array(z.string()),
  settledRunIds: z.array(z.string()).default([]),
  cancelRequested: z.boolean().default(false),
  cancelRequestStatus: z.enum(['pending', 'accepted', 'failed']).optional().catch(undefined),
  userCancelled: z.boolean(),
  lastError: z.string().nullable(),
  blockedReason: z.string().nullable(),
  estimatedCu: z.number().nonnegative(),
  spentCu: z.number().nonnegative(),
  gridParams: GridParamsSchema.nullable(),
  metrics: QueueMetricsSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
});

const GridBatchSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  createdAt: z.number(),
  itemIds: z.array(z.string()),
  totalCombinations: z.number().int().positive(),
  maxTotalCuBudget: z.number().positive().nullable(),
  estimatedTotalCu: z.number().nonnegative(),
});

const CircuitBreakerSchema = z.object({
  tripped: z.boolean(),
  reason: z.string().nullable(),
  trippedAt: z.number().nullable(),
  recentFailures: z.array(
    z.object({ reason: z.string(), normalizedReason: z.string(), at: z.number(), queueId: z.string() }),
  ),
});

export const PersistedStateSchema = z.object({
  holds:z.array(z.object({runId:z.string(),itemId:z.string(),batchId:z.string().nullable(),amount:z.number().positive().finite()})).optional(),
  version: z.literal(1),
  paused: z.boolean(),
  pauseReason: z.string().nullable(),
  totalSpentCu: z.number().nonnegative(),
  circuitBreaker: CircuitBreakerSchema,
  items: z.array(WorkflowQueueItemSchema),
  batches: z.array(GridBatchSchema),
  updatedAt: z.number(),
});

export function createInitialState(now: number): PersistedWorkflowState {
  return {
    version: 1,
    paused: false,
    pauseReason: null,
    totalSpentCu: 0,
    circuitBreaker: { tripped: false, reason: null, trippedAt: null, recentFailures: [] },
    items: [],
    batches: [],
    updatedAt: now,
  };
}

export function normalizeFailureReason(reason: string): string {
  return reason.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function makeQueueId(now: number): string {
  return `wf-${now.toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

export function buildQueueItem(
  input: EnqueueJobInput,
  opts: { paused: boolean; defaultAutoRelay: boolean; now: number },
): WorkflowQueueItem {
  guardQueueData([input.title,input.payload]);
  const scheduleAt = input.scheduleAt ?? null;
  const status = opts.paused ? 'paused' : scheduleAt !== null && scheduleAt > opts.now ? 'waiting_schedule' : 'queued';
  const initialCkpt =
    typeof input.payload.resumeCheckpointPath === 'string' && input.payload.resumeCheckpointPath.trim()
      ? input.payload.resumeCheckpointPath.trim()
      : null;
  const initialRelayCount =
    input.kind === 'train_resume' && typeof input.payload.relayCount === 'number' && Number.isFinite(input.payload.relayCount) && input.payload.relayCount > 0
      ? Math.min(MAX_AUTO_RELAYS, Math.floor(input.payload.relayCount))
      : 0;
  return {
    id: makeQueueId(opts.now),
    kind: input.kind,
    title: input.title,
    status,
    payload: structuredClone(input.payload),
    batchId: input.batchId ?? null,
    priority: 0,
    scheduleAt,
    autoRelayOnDisconnect: input.autoRelayOnDisconnect ?? opts.defaultAutoRelay,
    autoSwitchAccountOnLowCu: input.autoSwitchAccountOnLowCu ?? false,
    notifyOnFinish: input.notifyOnFinish ?? true,
    relayCount: initialRelayCount,
    maxAutoRelays: input.maxAutoRelays??MAX_AUTO_RELAYS,
    latestCheckpointPath: initialCkpt,
    relayCheckpoint: input.relayCheckpoint ?? null,
    activeRunId: null,
    activeDispatchKey: null,
    pendingDispatchKey: null,
    runHistoryIds: [],
    handledTerminalRunIds: [],
    settledRunIds: [],
    cancelRequested: false,
    userCancelled: false,
    lastError: null,
    blockedReason: null,
    estimatedCu: input.estimatedCu ?? 0,
    spentCu: 0,
    gridParams: input.gridParams ? { ...input.gridParams } : null,
    metrics: {},
    createdAt: opts.now,
    updatedAt: opts.now,
    startedAt: null,
    finishedAt: null,
  };
}

export function resolveRunSpentCu(run: RunRecord, item: WorkflowQueueItem): number {
  if(run.engineId==='stelaxis.training-engine'){
    const actual=run.metrics.spentCu;
    return typeof actual==='number'&&Number.isFinite(actual)&&actual>=0?actual:0;
  }
  const sessionSpend = run.session?.estimatedSpendCu;
  if (typeof sessionSpend === 'number' && Number.isFinite(sessionSpend) && sessionSpend > 0) return sessionSpend;
  const metricSpend = (run.metrics as Record<string, unknown>).spentCu;
  if (typeof metricSpend === 'number' && Number.isFinite(metricSpend) && metricSpend > 0) return metricSpend;
  if (typeof sessionSpend === 'number' && Number.isFinite(sessionSpend) && sessionSpend === 0) return 0;
  if (typeof metricSpend === 'number' && Number.isFinite(metricSpend) && metricSpend === 0) return 0;
  // A planned estimate is never a settlement receipt.
  return 0;
}

export function extractFinalLoss(run: RunRecord, prev?: number | null): number | null {
  if (typeof run.metrics.loss === 'number' && Number.isFinite(run.metrics.loss)) return run.metrics.loss;
  const history = run.metrics.lossHistory;
  if (Array.isArray(history) && history.length > 0) {
    const last = history[history.length - 1];
    if (last && typeof last.loss === 'number' && Number.isFinite(last.loss)) return last.loss;
  }
  return prev ?? null;
}

export function extractSamplePreview(run: RunRecord, prev?: string | null): string | null {
  const samples = run.metrics.samples;
  if (Array.isArray(samples) && samples.length > 0) {
    const last = samples[samples.length - 1];
    if (last) return last.localPreviewPath || last.remotePath || prev || null;
  }
  return prev ?? null;
}

const SyncedCheckpointSchema = AutoRelayCheckpointSchema.and(z.object({
  verified: z.literal(true),
  remotePath: z.string().trim().min(1),
  fileName: z.string().trim().min(1),
  step: z.number().int().nonnegative().safe(),
  syncedAt: z.number().finite().nonnegative(),
}));

export function extractVerifiedCheckpoint(run: RunRecord): AutoRelayCheckpoint | null {
  const parsed = SyncedCheckpointSchema.safeParse((run.metrics as Record<string, unknown>).lastSyncedCheckpoint);
  if (!parsed.success || parsed.data.runId !== run.id) return null;
  return AutoRelayCheckpointSchema.parse(parsed.data);
}

export function extractCheckpointFromRun(run: RunRecord): string | null {
  return extractVerifiedCheckpoint(run)?.localPath ?? null;
}

export function extractAutoRelayCheckpoint(run: RunRecord): AutoRelayCheckpoint | null {
  const metrics = run.metrics as Record<string, unknown>;
  if (run.status !== 'failed' || metrics.failureKind !== 'disconnect'
    || metrics.relayEligible !== true || metrics.oomDetected === true) return null;
  return extractVerifiedCheckpoint(run);
}

export async function listAvailableDatasets(ctx: PluginContext): Promise<{
  datasets: WorkflowDatasetOption[];
  providerCount: number;
  datasetManagePath: string | null;
}> {
  const providers = ctx.registry.listDatasetProviders();
  const settled = await Promise.allSettled(
    providers.map(async (dp) => {
      const list = await dp.listDatasets();
      return list
        .filter((d) => typeof d.id === 'string' && d.id.trim().length > 0)
        .map((d): WorkflowDatasetOption => ({
          id: d.id, name: d.name, fileCount: d.fileCount, totalBytes: d.totalBytes, providerId: dp.id,
        }));
    }),
  );
  const datasets = settled
    .filter((r): r is PromiseFulfilledResult<WorkflowDatasetOption[]> => r.status === 'fulfilled')
    .flatMap((r) => r.value);
  return { datasets, providerCount: providers.length, datasetManagePath: providers[0] ? `/p/${providers[0].id}` : null };
}

export async function validateDatasetAvailability(
  ctx: PluginContext,
  payload: Record<string, unknown>,
): Promise<TrainingReadinessResult> {
  if (payload.localDatasetPath !== undefined) return { available: false, reason: '本机文件夹需直接启动训练，队列需要托管数据集' };
  const datasetId = typeof payload.datasetId === 'string' ? payload.datasetId.trim() : '';
  if (!datasetId) return { available: false, reason: '未选择有效数据集，请先选择可用数据集' };
  const reqProviderId =
    typeof payload.datasetProviderId === 'string' && payload.datasetProviderId.trim()
      ? payload.datasetProviderId.trim()
      : undefined;
  if (reqProviderId) {
    const dp = ctx.registry.getDatasetProvider(reqProviderId);
    if (!dp) return { available: false, reason: `未找到指定的数据集提供器：${reqProviderId}` };
    const found = await dp.getDataset(datasetId).catch(() => null);
    return found ? { available: true } : { available: false, reason: `所选数据集不可用或不存在：${datasetId}` };
  }
  const providers = ctx.registry.listDatasetProviders();
  if (providers.length === 0) return { available: false, reason: '未启用数据集插件或暂无可用数据集，禁止发车' };
  for (const dp of providers) {
    const found = await dp.getDataset(datasetId).catch(() => null);
    if (found) return { available: true };
  }
  return { available: false, reason: `所选数据集不可用或不存在：${datasetId}` };
}
