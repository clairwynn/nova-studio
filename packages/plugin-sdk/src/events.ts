import type { PluginDescriptor } from './manifest.js';
import type { RunRecord, RunEventRecord } from './plugin.js';
import type { CloudDownloadProgress } from './storage.js';

export type StelaxisEventV1 =
  | { type: 'plugin.changed'; plugins: PluginDescriptor[]; revision?: number }
  | { type: 'run.updated'; run: RunRecord }
  | { type: 'run.log'; runId: string; entry: RunEventRecord }
  | { type: 'compute.changed'; providerId: string }
  | { type: 'dataset.changed' }
  | { type: 'settings.changed'; scope: string }
  | { type: 'notification'; level: 'info' | 'success' | 'warning' | 'error'; title: string; body?: string };

export type StelaxisEventV2Additions =
  | { type: 'storage.download.progress'; runId?: string; progress: CloudDownloadProgress }
  | { type: 'storage.cache.changed' }
  | { type: 'dataset.ready_for_train'; datasetId: string; datasetName: string }
  | { type: 'train.checkpoint.saved'; runId: string; step: number; remotePath: string; syncedLocalPath?: string; verified?:boolean; sha256?:string }
  | { type: 'train.sample.ready'; runId: string; step: number; previewUrl: string }
  | { type: 'train.artifact.delivered'; runId: string; jobName: string; loraFiles: string[]; comfyImported: boolean }
  | { type: 'comfyui.ready'; runId: string; localUrl: string; sessionName: string }
  | { type: 'workflow.queue.updated'; activeCount: number; queuedCount: number };

export type StelaxisEvent = StelaxisEventV1 | StelaxisEventV2Additions | StelaxisEventV3Additions;

export type TrainHealthAlertCode = 'GRAD_EXPLODE' | 'GRAD_ZERO' | 'NAN_LOSS' | 'OVERFIT_SIGNAL';

export type StelaxisEventV3Additions =
  | { type: 'train.health.alert'; runId: string; code: TrainHealthAlertCode; step: number; fact: string }
  | { type: 'train.paused'; runId: string; step: number; checkpointPath: string }
  | { type: 'train.resumed'; runId: string; fromStep: number }
  | { type: 'train.param.patched'; runId: string; patch: Record<string, unknown>; appliedAtStep?: number }
  | { type: 'train.model_pack.changed' }
  | { type: 'storage.queue.updated'; activeCount: number; queuedCount: number }
  | { type: 'storage.artifact.changed' }
  | {type:'comfyui.instance.changed';runId:string}
  | {type:'comfyui.disk';runId:string;available:number;level:'normal'|'warning'|'critical'}
  | { type: 'comfyui.backup.status'; runId: string; dirtyWorkflows: number; dirtyNodes: number }
  | { type: 'dataset.tagger.progress'; datasetId: string; jobId?: string; failed?: number; done: number; total: number; stage: string }
  | { type: 'dataset.collector.progress'; jobId: string; failed?: number; done: number; total: number; stage: string };
