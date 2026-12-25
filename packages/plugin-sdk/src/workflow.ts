import type { RunRecord } from './plugin.js';

export type AutomationJobKind = 'train_single' | 'train_resume' | 'train_grid_sweep';

export interface AutomationJobEnqueueRequest {
  kind: AutomationJobKind;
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
  enqueue(req: AutomationJobEnqueueRequest): Promise<AutomationJobEnqueueResult>;
  listQueue(): Promise<AutomationQueueItem[]>;
}

export interface TrainingWorkloadStartOptions {
  idempotencyKey?: string;
  expectedAccountId?: string;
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
