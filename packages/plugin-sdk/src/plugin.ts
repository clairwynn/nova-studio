import type { LossHistoryPoint, TrainTelemetryEventV3 } from './trainProtocol.js';
import type { ComputeProvider, ComputeSession } from './compute.js';
import type { DatasetCollectorProvider, DatasetProvider, DatasetTaggerProvider } from './dataset.js';
import type { ComfyWorkloadPort, ResourceReference, ResourceRefProvider, SessionLockOwner } from './resources.js';
import type { StelaxisEvent } from './events.js';
import type { PluginCategory, PluginDescriptor, PluginGroup, PluginManifest, PluginNavItem } from './manifest.js';
import type { CloudDownloadProgress, StorageCloudProvider } from './storage.js';
import type { SampleImageEvent, TrainingEngine } from './training.js';
import type { TrainingDiagnostic, TrainingLossState } from './trainingDiagnostics.js';
import type { TrainingWorkloadPort, WorkflowAutomationPort, VerifiedHandoff } from './workflow.js';

export type { StelaxisEvent, StelaxisEventV1, StelaxisEventV2Additions } from './events.js';

export interface Disposable {
  dispose(): void | Promise<void>;
}

export type RunStatus =
  | 'idle'
  | 'preflight'
  | 'downloading'
  | 'grabbing'
  | 'mounting'
  | 'awaiting_auth'
  | 'uploading'
  | 'installing'
  | 'running'
  | 'paused'
  | 'finishing'
  | 'cancelling'
  | 'completed'
  | 'stopped'
  | 'failed';

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = Object.freeze([
  'preflight',
  'downloading',
  'grabbing',
  'mounting',
  'awaiting_auth',
  'uploading',
  'installing',
  'running',
  'finishing',
  'cancelling',
]);

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = Object.freeze([
  'completed',
  'stopped',
  'failed',
]);

const ACTIVE_RUN_STATUS_SET: ReadonlySet<RunStatus> = new Set(ACTIVE_RUN_STATUSES);
const TERMINAL_RUN_STATUS_SET: ReadonlySet<RunStatus> = new Set(TERMINAL_RUN_STATUSES);

export function isActiveRunStatus(status: RunStatus): boolean {
  return ACTIVE_RUN_STATUS_SET.has(status);
}

export function isTerminalRunStatus(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUS_SET.has(status);
}

export const MAX_LOSS_HISTORY_POINTS = 200;

export type { LossHistoryPoint } from './trainProtocol.js';

export interface RunRecord {
  id: string;
  /** Imported history is display-only, regardless of its original status. */
  readonly legacyReadOnly?: boolean;
  pluginId: string;
  kind: 'train' | 'comfyui' | 'workload' | (string & {});
  title: string;
  status: RunStatus;
  providerId: string;
  engineId?: string | null;
  session: ComputeSession | null;
  remoteRunDir?: string | null;
  logOffset: number;
  config: Record<string, unknown>;
  metrics: {
    step?: number;
    totalSteps?: number;
    loss?: number;
    speedText?: string;
    message?: string;
    authUrl?: string;
    authAccountEmail?: string;
    forwardUrl?: string;
    localPort?: number;
    localOutputPath?: string;
    driveOutputPath?: string;
    autoStopped?: boolean;
    lossHistory?: LossHistoryPoint[];
    verifiedHandoff?: VerifiedHandoff;
    lastSyncedCheckpoint?: {
      /** Historical v2 rows may have no owner. Never use those rows for an automatic relay. */
      runId?: string; localPath: string; remotePath: string; fileName: string; bytes: number;
      sha256: string; step: number; syncedAt: number; verified: true;
    };
    failureKind?: string;
    relayEligible?: boolean;
    telemetry?: TrainTelemetryEventV3;
    controls?: NonNullable<TrainTelemetryEventV3['controlAck']>[];
    delivered?: boolean;
    archivedAllRequiredTargets?: boolean;
    spentCu?: number;
    /** Provider meter difference for this run only. Never a billing receipt. */
    estimatedRunCu?: number;
    diagnostics?: {code:string;fact:string};
    trainingLossState?: TrainingLossState;
    trainingDiagnostic?: TrainingDiagnostic | null;
    samples?: SampleImageEvent[];
    preflightOk?: boolean;
    downloadProgress?: CloudDownloadProgress | null;
  };
  autoStop: boolean;
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export interface RunEventRecord {
  id: number;
  runId: string;
  seq: number;
  level: 'info' | 'warn' | 'error' | 'metric';
  message: string;
  step?: number | null;
  loss?: number | null;
  createdAt: number;
}

export interface ScopedLogger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export interface ScopedEventBus {
  emit(event: StelaxisEvent): void;
  on<T extends StelaxisEvent['type']>(
    type: T,
    handler: (event: Extract<StelaxisEvent, { type: T }>) => void,
  ): Disposable;
}

export interface PluginSettingsStore {
  getAll(): Record<string, unknown>;
  get<T = unknown>(key: string, fallback?: T): T;
  set(key: string, value: unknown, opts?: { secret?: boolean }): void;
  getCore<T = unknown>(key: string, fallback?: T): T;
}

export interface PluginDiagnosticItem {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  severity?: 'ok' | 'info' | 'warning' | 'error';
}

export interface CapabilityRegistry {
  registerResourceRefProvider?(provider: ResourceRefProvider): Disposable;
  listResourceRefs?(resourceType: ResourceReference['resourceType'], resourceId: string): Promise<ResourceReference[]>;
  registerDatasetTaggerProvider?(provider: DatasetTaggerProvider): Disposable;
  getDatasetTaggerProvider?(id?: string): DatasetTaggerProvider | null;
  listDatasetTaggerProviders?(): DatasetTaggerProvider[];
  registerDatasetCollectorProvider?(provider: DatasetCollectorProvider): Disposable;
  getDatasetCollectorProvider?(id?: string): DatasetCollectorProvider | null;
  listDatasetCollectorProviders?(): DatasetCollectorProvider[];
  registerComfyWorkload?(port: ComfyWorkloadPort): Disposable;
  getComfyWorkload?(id?: string): ComfyWorkloadPort | null;
  listComfyWorkloads?(): ComfyWorkloadPort[];

  registerComputeProvider(provider: ComputeProvider): Disposable;
  getComputeProvider(id?: string): ComputeProvider | null;
  listComputeProviders(): ComputeProvider[];

  registerTrainingEngine(engine: TrainingEngine): Disposable;
  getTrainingEngine(id: string): TrainingEngine | null;
  listTrainingEngines(): TrainingEngine[];

  registerDatasetProvider(provider: DatasetProvider): Disposable;
  getDatasetProvider(id?: string): DatasetProvider | null;
  listDatasetProviders(): DatasetProvider[];

  registerStorageProvider(provider: StorageCloudProvider): Disposable;
  getStorageProvider(id?: string): StorageCloudProvider | null;
  listStorageProviders(): StorageCloudProvider[];

  registerWorkflowPort(port: WorkflowAutomationPort): Disposable;
  getWorkflowPort(id?: string): WorkflowAutomationPort | null;
  listWorkflowPorts(): WorkflowAutomationPort[];

  registerTrainingWorkload?(port: TrainingWorkloadPort): Disposable;
  getTrainingWorkload?(id?: string): TrainingWorkloadPort | null;
  listTrainingWorkloads?(): TrainingWorkloadPort[];
}

export interface RunOrchestratorPort {
  acquireSessionLock?(sessionKey: string, ownerRunId: string, label: string): Disposable | null;
  getSessionReleaseHold?(session: ComputeSession): ComputeSession['releaseHold'];
  getSessionLockOwner?(sessionKey: string): SessionLockOwner | null;
  createRun(input: Omit<RunRecord, 'startedAt' | 'updatedAt' | 'finishedAt' | 'logOffset' | 'legacyReadOnly'>): RunRecord;
  getRun(id: string): RunRecord | null;
  listRuns(filter?: { kind?: RunRecord['kind']; pluginId?: string; limit?: number }): RunRecord[];
  updateRun(id: string, patch: Partial<Pick<RunRecord, 'status' | 'session' | 'remoteRunDir' | 'logOffset' | 'config' | 'metrics' | 'finishedAt'>>): RunRecord | null;
  appendLog(runId: string, level: RunEventRecord['level'], message: string, metric?: { step?: number; loss?: number }): RunEventRecord;
  listLogs(runId: string, opts?: { sinceSeq?: number; limit?: number; tail?: boolean }): RunEventRecord[];
  acquireGlobalGrabLock(ownerId: string): Disposable | null;
  registerReattachHandler(pluginId: string, handler: (run: RunRecord) => Promise<void>): Disposable;
}

export interface PluginHttpRequest {
  method: string;
  path: string;
  query: Record<string, string | undefined>;
  params: Record<string, string>;
  body: unknown;
  headers: Record<string, string | undefined>;
  rawRequest?: unknown;
  rawReply?: unknown;
  signal: AbortSignal;
}

export interface PluginHttpResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  handled?: boolean;
}

export interface PluginRouteDefinition {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  rawBody?: boolean;
  handler: (req: PluginHttpRequest) => Promise<PluginHttpResponse> | PluginHttpResponse;
}

export interface PluginContext {
  readonly pluginId: string;
  readonly manifest: PluginManifest;
  readonly rootDir: string;
  readonly dataDir: string;
  readonly appDataRoot: string;
  readonly logger: ScopedLogger;
  readonly events: ScopedEventBus;
  readonly settings: PluginSettingsStore;
  readonly registry: CapabilityRegistry;
  readonly runs: RunOrchestratorPort;
  readonly subscriptions: Disposable[];
  registerRoute(route: PluginRouteDefinition): Disposable;
  registerInterval(fn: () => void | Promise<void>, intervalMs: number): Disposable;
  registerDiagnostic(fn: () => Promise<PluginDiagnosticItem[]> | PluginDiagnosticItem[]): Disposable;
}

export interface PluginGroupDependencySummary {
  group: PluginGroup;
  optional: boolean;
  satisfied: boolean;
  activeProviders: string[];
}

export interface PluginGroupSummary {
  id: PluginGroup;
  label: string;
  order: number;
  totalCount: number;
  activeCount: number;
  pluginIds: string[];
  plugins: PluginDescriptor[];
  dependencies: PluginGroupDependencySummary[];
}

export interface SidebarNavItem extends PluginNavItem {
  pluginId: string;
  group: PluginGroup;
  category: PluginCategory;
}

export interface PluginServerModule {
  activate(ctx: PluginContext): Promise<void> | void;
  deactivate?(): Promise<void> | void;
  onMigrateSettings?(
    fromVersion: number,
    toVersion: number,
    currentValues: Record<string, unknown>,
    ctx?: { pluginId: string; manifest: PluginManifest },
  ): Promise<Record<string, unknown>> | Record<string, unknown>;
}

export function defineServerPlugin(mod: PluginServerModule): PluginServerModule {
  return mod;
}

export * from './pluginClient.js';
