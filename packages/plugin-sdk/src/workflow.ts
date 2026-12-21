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
