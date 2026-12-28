import { z } from 'zod';
import type { RunRecord } from './plugin.js';

export type AutomationJobKind = 'train_single' | 'train_resume' | 'train_grid_sweep' | 'train_pipeline';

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
