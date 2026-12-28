import { z } from 'zod';
import type { RunRecord } from './plugin.js';

export type AutomationJobKind = 'train_single' | 'train_resume' | 'train_grid_sweep' | 'train_pipeline';

const sha256=z.string().regex(/^[a-f0-9]{64}$/);
const local=z.string().trim().min(1).max(2200).refine(p=>
  /^(?:[A-Za-z]:[\\/]|\/(?!\/))/.test(p)&&!p.includes('\0')&&!p.split(/[\\/]/).includes('..'),'需要本机绝对路径');
export const VerifiedHandoffSchema=z.object({
  step:z.number().int().positive().safe(),
  weights:z.object({path:local,sha256,size:z.number().int().positive().safe()}).strict(),
  state:z.object({path:local,manifestSha256:sha256}).strict().optional(),
}).strict();
export type VerifiedHandoff=z.infer<typeof VerifiedHandoffSchema>;
export const TrainingHandoffSchema=VerifiedHandoffSchema.extend({
  runId:z.string().trim().min(1).max(160),handoffMode:z.enum(['initWeightsPath','resumeStatePath']),
}).refine(v=>v.handoffMode!=='resumeStatePath'||!!v.state,'缺少完整训练状态');
export type TrainingHandoff=z.infer<typeof TrainingHandoffSchema>;

export interface PipelineStage {
  title: string;
  config: Record<string, unknown>;
  handoffMode: 'initWeightsPath' | 'resumeStatePath' | 'none';
}

export interface EnqueuePipelineRequest {
  title: string;
  stages: PipelineStage[];
  notifyOnFinish?: boolean;
  pushFinalToComfy?: boolean;
  comfyInstanceId?: string;
  scheduleAt?: number | null;
  autoRelayOnDisconnect?: boolean;
  maxAutoRelays?: number;
}

export const AutoRelayCheckpointSchema = z.object({
  runId: z.string().trim().min(1),
  localPath: z.string().trim().min(1),
  bytes: z.number().int().positive().safe(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i).transform((sha256) => sha256.toLowerCase()),
});

export type AutoRelayCheckpoint = z.infer<typeof AutoRelayCheckpointSchema>;
export type RelayCheckpointValidation =
  | { state: 'ready' }
  | { state: 'pending' | 'invalid'; reason: string };

export interface AutomationJobEnqueueRequest {
  kind: AutomationJobKind;
  relayCheckpoint?: AutoRelayCheckpoint;
  title: string;
  payload: Record<string, unknown>;
  scheduleAt?: number | null;
  autoRelayOnDisconnect?: boolean;
  autoSwitchAccountOnLowCu?: boolean;
  notifyOnFinish?: boolean;
  maxAutoRelays?: number;
  estimatedCu?: number;
}

export interface AutomationJobEnqueueResult {
  queueId: string;
}

export type AutomationQueueItemStatus = 'queued' | 'running' | 'paused' | 'completed' | 'failed';

export interface AutomationQueueItem {
  id: string;
  title: string;
  status: AutomationQueueItemStatus;
  createdAt: number;
}

export interface WorkflowAutomationPort {
  readonly id: string;
  appendPipelineStage?(pipelineId:string,stage:PipelineStage):Promise<{pipelineId:string}>;
  enqueuePipeline?(req: EnqueuePipelineRequest): Promise<{ pipelineId: string }>;
  enqueue(req: AutomationJobEnqueueRequest): Promise<AutomationJobEnqueueResult>;
  listQueue(): Promise<AutomationQueueItem[]>;
}

export interface TrainingWorkloadStartOptions {
  idempotencyKey?: string;
  expectedAccountId?: string;
  relayCheckpoint?: AutoRelayCheckpoint;
}

export interface TrainingWorkloadStartResult {
  accepted: boolean;
  runId?: string;
  run?: RunRecord;
  deduplicated?: boolean;
  error?: string;
  status?: number;
}

export interface TrainingWorkloadCancelOptions {
  stopSession?: boolean;
}

export interface TrainingWorkloadCancelResult {
  accepted: boolean;
  error?: string;
  status?: number;
}

export interface TrainingWorkloadPort {
  readonly id: string;
  readonly displayName?: string;
  verifyRelayCheckpoint?(checkpoint: AutoRelayCheckpoint): RelayCheckpointValidation;
  pauseTraining?(runId:string):Promise<TrainingWorkloadCancelResult>;
  resumeTraining?(runId:string):Promise<TrainingWorkloadCancelResult>;
  startTraining(
    payload: Record<string, unknown>,
    opts?: TrainingWorkloadStartOptions,
  ): Promise<TrainingWorkloadStartResult>;
  cancelTraining(
    runId: string,
    opts?: TrainingWorkloadCancelOptions,
  ): Promise<TrainingWorkloadCancelResult>;
  findRunByIdempotencyKey(key: string): Promise<RunRecord | null> | RunRecord | null;
}
