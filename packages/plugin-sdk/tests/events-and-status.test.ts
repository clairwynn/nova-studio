import { describe, expect, it } from 'vitest';
import {
  ACTIVE_RUN_STATUSES, TERMINAL_RUN_STATUSES, RESERVED_PLUGIN_IDS,
  PARAM_CONFLICT_MESSAGE_MAX_LENGTH, VRAM_CUDA_BASELINE_GB,
  PluginApiVersionSchema, PluginCategorySchema, PluginGroupSchema,
  PluginManifestSchema, PluginNavItemSchema, SettingsFieldSchema, TrainingRecipeSchema,
  ModelAssetRoleSchema, ModelAssetSourceTypeSchema, ModelAssetSourceSchema, VramRuleSchema,
  ParamConflictSeveritySchema, ParamConflictRuleSchema, ModelProfileCapabilitiesSchema,
  ModelProfileDtypeSchema, ModelProfileOutputFormatSchema, ModelProfileDefaultsSchema,
  ModelProfileSchema, estimateVramFromRule, estimateModelProfileVram,
  isActiveRunStatus, isTerminalRunStatus, defineClientPlugin, defineServerPlugin,
  type ArchiveArtifactDestination, type ArchiveArtifactRequest, type ArchiveArtifactResult,
  type ArchiveArtifactTargets, type AutomationJobEnqueueRequest, type AutomationJobEnqueueResult,
  type AutomationJobKind, type AutomationQueueItem, type AutomationQueueItemStatus,
  type CachedModelEntry, type CapabilityRegistry, type CloudDownloadProgress, type CloudDownloadStage,
  type Disposable, type EnsureAssetsRequest, type EnsureAssetsResult,
  type ModelAssetRole, type ModelAssetSource, type ModelAssetSourceType, type ModelProfile,
  type ModelProfileCapabilities, type ModelProfileDefaults, type ModelProfileDtype,
  type ModelProfileInput, type ModelProfileOutputFormat, type NovaEvent, type NovaEventV1,
  type NovaEventV2Additions, type ParamConflictRule, type ParamConflictSeverity,
  type PluginApiVersion, type PluginCategory, type PluginClientHost, type PluginDescriptor,
  type PluginGroup, type PluginManifestInput, type PreflightCheckId, type PreflightCheckItem,
  type PreflightCheckSeverity, type PreflightReport, type RunEventRecord, type RunRecord,
  type RunStatus, type SampleImageEvent, type ScopedEventBus, type SourceAccessCheckOptions,
  type SourceAccessCheckResult, type StorageCloudProvider, type TrainTelemetryEvent,
  type TrainingEngine, type TrainingEngineV2Extensions, type VramEstimateBreakdown,
  type VramEstimateConfig, type VramEstimateInput, type VramEstimator, type VramRule,
  type WorkflowAutomationPort,
} from '../src/index.js';

function isEventOfType<T extends NovaEvent['type']>(
  ev: NovaEvent,
  type: T,
): ev is Extract<NovaEvent, { type: T }> {
  return ev.type === type;
}

function createScopedBus(): ScopedEventBus {
  const listeners = new Set<(event: NovaEvent) => void>();
  return {
    emit(event: NovaEvent): void {
      for (const fn of listeners) fn(event);
    },
    on<T extends NovaEvent['type']>(
      type: T,
      handler: (event: Extract<NovaEvent, { type: T }>) => void,
    ): Disposable {
      const wrapped = (event: NovaEvent): void => {
        if (isEventOfType(event, type)) handler(event);
      };
      listeners.add(wrapped);
      return { dispose: () => { listeners.delete(wrapped); } };
    },
  };
}

function summarizeNovaEvent(ev: NovaEvent): string {
  switch (ev.type) {
    case 'plugin.changed': return `plugin.changed:${ev.plugins.length}`;
    case 'run.updated': return `run.updated:${ev.run.id}:${ev.run.status}`;
    case 'run.log': return `run.log:${ev.runId}:${ev.entry.seq}`;
    case 'compute.changed': return `compute.changed:${ev.providerId}`;
    case 'dataset.changed': return 'dataset.changed';
    case 'settings.changed': return `settings.changed:${ev.scope}`;
    case 'notification': return `notification:${ev.level}:${ev.title}`;
    case 'storage.download.progress': return `storage.download.progress:${ev.progress.taskId}:${ev.progress.stage}`;
    case 'storage.cache.changed': return 'storage.cache.changed';
    case 'dataset.ready_for_train': return `dataset.ready_for_train:${ev.datasetId}:${ev.datasetName}`;
    case 'train.checkpoint.saved': return `train.checkpoint.saved:${ev.runId}:${ev.step}:${ev.remotePath}`;
    case 'train.sample.ready': return `train.sample.ready:${ev.runId}:${ev.step}:${ev.previewUrl}`;
    case 'train.artifact.delivered': return `train.artifact.delivered:${ev.runId}:${ev.loraFiles.length}:${ev.comfyImported}`;
    case 'comfyui.ready': return `comfyui.ready:${ev.runId}:${ev.localUrl}:${ev.sessionName}`;
    case 'workflow.queue.updated': return `workflow.queue.updated:${ev.activeCount}/${ev.queuedCount}`;
    default: {
      const unreachable: never = ev;
      return unreachable;
    }
  }
}

function handleLegacyV1Event(ev: NovaEvent): string | null {
  switch (ev.type) {
    case 'plugin.changed': return `v1:plugins:${ev.plugins.length}`;
    case 'run.updated': return `v1:run:${ev.run.id}`;
    case 'run.log': return `v1:log:${ev.runId}`;
    case 'compute.changed': return `v1:compute:${ev.providerId}`;
    case 'dataset.changed': return 'v1:dataset';
    case 'settings.changed': return `v1:settings:${ev.scope}`;
    case 'notification': return `v1:notify:${ev.title}`;
    default: return null;
  }
}

function assertExhaustiveRunStatus(status: RunStatus): RunStatus {
  switch (status) {
    case 'idle': case 'preflight': case 'downloading': case 'grabbing': case 'mounting':
    case 'awaiting_auth': case 'uploading': case 'installing': case 'running':
    case 'finishing': case 'cancelling': case 'completed': case 'stopped': case 'failed':
      return status;
    default: {
      const unreachable: never = status;
      return unreachable;
    }
  }
}

const SAMPLE_RUN: RunRecord = {
  id: 'run-1', pluginId: 'nova.trainer-studio', kind: 'train', title: 'Anima v2',
  status: 'preflight', providerId: 'nova.provider-colab', session: null, logOffset: 0,
  config: {}, metrics: {}, autoStop: true, startedAt: 1, updatedAt: 1, finishedAt: null,
};
const SAMPLE_LOG: RunEventRecord = { id: 1, runId: 'run-1', seq: 1, level: 'info', message: 'started', createdAt: 1 };

describe('@nova/plugin-sdk public barrel exports', () => {
  it('exposes all v2 schemas, constants, runtime helpers, and strict types from the public entry', () => {
    const apiVer: PluginApiVersion = PluginApiVersionSchema.parse('2');
    const category: PluginCategory = PluginCategorySchema.parse('storage');
    const group: PluginGroup = PluginGroupSchema.parse('storage');
    const manifestInput: PluginManifestInput = {
      id: 'ext.export-check', name: 'Export Check', version: '2.0.0', apiVersion: apiVer,
      category, settingsSchemaVersion: 1, entry: { server: './dist/server.mjs' }, contributes: { group },
    };
    expect(PluginManifestSchema.parse(manifestInput).contributes.group).toBe('storage');
    expect(PluginNavItemSchema.parse({ id: 'n', label: 'N', path: '/p/ext.export-check', icon: 'Box' }).order).toBe(50);
    expect(SettingsFieldSchema.parse({ key: 'k', label: 'K', type: 'text' }).key).toBe('k');
    expect(RESERVED_PLUGIN_IDS.has('core')).toBe(true);
    expect(TrainingRecipeSchema.parse({ id: 'r', engineId: 'e', name: 'R', modelArch: 'dit', defaultConfig: {} }).schemaVersion).toBe(1);

    const role: ModelAssetRole = ModelAssetRoleSchema.parse('transformer');
    const srcType: ModelAssetSourceType = ModelAssetSourceTypeSchema.parse('huggingface');
    const asset: ModelAssetSource = ModelAssetSourceSchema.parse({ role, sourceType: srcType, repoOrUrl: 'org/model' });
    const vram: VramRule = VramRuleSchema.parse({ baseModelGb: 16, quantizedModelGb: 9, minSupportedVramGb: 12, recommendedVramGb: 24 });
    const severity: ParamConflictSeverity = ParamConflictSeveritySchema.parse('warning');
    const conflict: ParamConflictRule = ParamConflictRuleSchema.parse({ id: 'c1', when: {}, severity, message: 'short' });
    const caps: ModelProfileCapabilities = ModelProfileCapabilitiesSchema.parse({});
    const dtype: ModelProfileDtype = ModelProfileDtypeSchema.parse('bf16');
    const outFmt: ModelProfileOutputFormat = ModelProfileOutputFormatSchema.parse('safetensors');
    const defaults: ModelProfileDefaults = ModelProfileDefaultsSchema.parse({ dtype });
    const profileInput: ModelProfileInput = {
      id: 'anima.v2', name: 'Anima', family: 'anima', engineAdapter: 'headless',
      assets: [asset], vram, capabilities: caps, defaults, conflictRules: [conflict], outputFormat: outFmt,
    };
    const profile: ModelProfile = ModelProfileSchema.parse(profileInput);
    const estInput: VramEstimateInput = { vram: profile.vram, quantize: true };
    const estConfig: VramEstimateConfig = { batchSize: 1 };
    const estimator: VramEstimator = estimateModelProfileVram;
    const estA: VramEstimateBreakdown = estimateVramFromRule(estInput);
    const estB: VramEstimateBreakdown = estimator(profile, estConfig);
    expect(estA.totalGb).toBe(estB.totalGb);
    expect(PARAM_CONFLICT_MESSAGE_MAX_LENGTH).toBe(60);
    expect(VRAM_CUDA_BASELINE_GB).toBe(1.2);

    const stage: CloudDownloadStage = 'downloading';
    const progress: CloudDownloadProgress = { taskId: 't1', assetRole: 'vae', sourceLabel: 'hf', downloadedBytes: 1, totalBytes: 2, speedBytesPerSec: 1, cacheHit: false, stage };
    const targets: ArchiveArtifactTargets = { localOutputDir: '/out' };
    const dest: ArchiveArtifactDestination = { target: 'local', path: '/out/a' };
    const kind: AutomationJobKind = 'train_single';
    const qStatus: AutomationQueueItemStatus = 'queued';
    const checkId: PreflightCheckId = 'vram';
    const checkSev: PreflightCheckSeverity = 'ok';
    const checkItem: PreflightCheckItem = { id: checkId, label: 'VRAM', ok: true, severity: checkSev, detail: 'ok' };
    const report: PreflightReport = { ok: true, estimatedVramGb: estB.totalGb, checks: [checkItem] };
    const sampleImg: SampleImageEvent = { step: 10, promptIndex: 0, remotePath: '/r/s.png', createdAt: 1 };
    const telemetry: TrainTelemetryEvent = { step: 10, loss: 0.1 };
    const typeRefs: [
      EnsureAssetsRequest | null, EnsureAssetsResult | null, ArchiveArtifactRequest | null,
      ArchiveArtifactResult | null, CachedModelEntry | null, SourceAccessCheckOptions | null,
      SourceAccessCheckResult | null, StorageCloudProvider | null, AutomationJobEnqueueRequest | null,
      AutomationJobEnqueueResult | null, AutomationQueueItem | null, WorkflowAutomationPort | null,
      TrainingEngineV2Extensions | null, TrainingEngine | null, CapabilityRegistry | null,
      PluginDescriptor | null, PluginClientHost | null,
    ] = [null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null];
    expect(typeRefs).toHaveLength(17);
    expect([progress.stage, targets.localOutputDir, dest.target, kind, qStatus, report.ok, sampleImg.step, telemetry.step]).toHaveLength(8);
    expect(typeof defineServerPlugin).toBe('function');
    expect(typeof defineClientPlugin).toBe('function');
  });
});

describe('NovaEvent 15-variant discriminated union & v1 compatibility', () => {
  const v1Events: readonly NovaEventV1[] = [
    { type: 'plugin.changed', plugins: [] },
    { type: 'run.updated', run: SAMPLE_RUN },
    { type: 'run.log', runId: 'run-1', entry: SAMPLE_LOG },
    { type: 'compute.changed', providerId: 'nova.provider-colab' },
    { type: 'dataset.changed' },
    { type: 'settings.changed', scope: 'core' },
    { type: 'notification', level: 'info', title: 'ready', body: 'ok' },
  ];

  const v2Events: readonly NovaEventV2Additions[] = [
    {
      type: 'storage.download.progress', runId: 'run-1',
      progress: { taskId: 'dl-1', assetRole: 'transformer', sourceLabel: 'hf', downloadedBytes: 50, totalBytes: 100, speedBytesPerSec: 25, cacheHit: false, stage: 'downloading' },
    },
    { type: 'storage.cache.changed' },
    { type: 'dataset.ready_for_train', datasetId: 'ds-1', datasetName: 'portraits' },
    { type: 'train.checkpoint.saved', runId: 'run-1', step: 250, remotePath: '/out/s250', syncedLocalPath: '/local/s250' },
    { type: 'train.sample.ready', runId: 'run-1', step: 500, previewUrl: '/samples/500.png' },
    { type: 'train.artifact.delivered', runId: 'run-1', jobName: 'anima', loraFiles: ['a.safetensors'], comfyImported: true },
    { type: 'comfyui.ready', runId: 'run-2', localUrl: 'http://127.0.0.1:8188', sessionName: 'gpu-l4' },
    { type: 'workflow.queue.updated', activeCount: 1, queuedCount: 4 },
  ];

  it('narrows all 7 v1 + 8 v2 = 15 variants exhaustively via switch and ScopedEventBus.on', () => {
    const allEvents: readonly NovaEvent[] = [...v1Events, ...v2Events];
    expect(v1Events).toHaveLength(7);
    expect(v2Events).toHaveLength(8);
    expect(allEvents).toHaveLength(15);
    expect(new Set(allEvents.map((e) => e.type)).size).toBe(15);
    expect(allEvents.map(summarizeNovaEvent)).toEqual([
      'plugin.changed:0', 'run.updated:run-1:preflight', 'run.log:run-1:1',
      'compute.changed:nova.provider-colab', 'dataset.changed', 'settings.changed:core',
      'notification:info:ready', 'storage.download.progress:dl-1:downloading', 'storage.cache.changed',
      'dataset.ready_for_train:ds-1:portraits', 'train.checkpoint.saved:run-1:250:/out/s250',
      'train.sample.ready:run-1:500:/samples/500.png', 'train.artifact.delivered:run-1:1:true',
      'comfyui.ready:run-2:http://127.0.0.1:8188:gpu-l4', 'workflow.queue.updated:1/4',
    ]);

    const bus = createScopedBus();
    const received: string[] = [];
    const subs: Disposable[] = [
      bus.on('storage.download.progress', (ev) => received.push(`${ev.runId}:${ev.progress.downloadedBytes}/${ev.progress.totalBytes}`)),
      bus.on('storage.cache.changed', (ev) => received.push(ev.type)),
      bus.on('dataset.ready_for_train', (ev) => received.push(`${ev.datasetId}:${ev.datasetName}`)),
      bus.on('train.checkpoint.saved', (ev) => received.push(`${ev.step}:${ev.syncedLocalPath ?? ''}`)),
      bus.on('train.sample.ready', (ev) => received.push(`${ev.step}:${ev.previewUrl}`)),
      bus.on('train.artifact.delivered', (ev) => received.push(`${ev.jobName}:${ev.comfyImported}`)),
      bus.on('comfyui.ready', (ev) => received.push(`${ev.localUrl}@${ev.sessionName}`)),
      bus.on('workflow.queue.updated', (ev) => received.push(`${ev.activeCount}+${ev.queuedCount}`)),
    ];
    for (const ev of allEvents) bus.emit(ev);
    expect(received).toEqual([
      'run-1:50/100', 'storage.cache.changed', 'ds-1:portraits', '250:/local/s250',
      '500:/samples/500.png', 'anima:true', 'http://127.0.0.1:8188@gpu-l4', '1+4',
    ]);
    for (const d of subs) d.dispose();
    for (const ev of allEvents) bus.emit(ev);
    expect(received).toHaveLength(8);
  });

  it('keeps legacy v1-only consumers compiling and running cleanly when v2 events are emitted', () => {
    const allEvents: readonly NovaEvent[] = [...v1Events, ...v2Events];
    expect(allEvents.map(handleLegacyV1Event).filter((v): v is string => v !== null)).toHaveLength(7);

    const bus = createScopedBus();
    const legacySeen: string[] = [];
    const subRun = bus.on('run.updated', (ev) => legacySeen.push(ev.run.status));
    const subNotify = bus.on('notification', (ev) => legacySeen.push(ev.title));
    for (const ev of v1Events) bus.emit(ev);
    for (const ev of v2Events) bus.emit(ev);
    expect(legacySeen).toEqual(['preflight', 'ready']);
    subRun.dispose();
    subNotify.dispose();
  });
});

describe('RunStatus 14-state classification helpers', () => {
  const ALL_RUN_STATUSES: readonly RunStatus[] = [
    'idle', 'preflight', 'downloading', 'grabbing', 'mounting', 'awaiting_auth', 'uploading',
    'installing', 'running', 'finishing', 'cancelling', 'completed', 'stopped', 'failed',
  ];

  it('partitions all 14 statuses into 10 active, 3 terminal, and idle with strict mutual exclusion', () => {
    expect(ALL_RUN_STATUSES).toHaveLength(14);
    expect(new Set(ALL_RUN_STATUSES).size).toBe(14);
    for (const status of ALL_RUN_STATUSES) expect(assertExhaustiveRunStatus(status)).toBe(status);

    expect(Object.isFrozen(ACTIVE_RUN_STATUSES)).toBe(true);
    expect(Object.isFrozen(TERMINAL_RUN_STATUSES)).toBe(true);
    expect(ACTIVE_RUN_STATUSES).toEqual([
      'preflight', 'downloading', 'grabbing', 'mounting', 'awaiting_auth',
      'uploading', 'installing', 'running', 'finishing', 'cancelling',
    ]);
    expect(TERMINAL_RUN_STATUSES).toEqual(['completed', 'stopped', 'failed']);
    expect(isActiveRunStatus('idle')).toBe(false);
    expect(isTerminalRunStatus('idle')).toBe(false);
    expect(isActiveRunStatus('preflight')).toBe(true);
    expect(isActiveRunStatus('downloading')).toBe(true);

    let activeCount = 0;
    let terminalCount = 0;
    let neutralCount = 0;
    for (const status of ALL_RUN_STATUSES) {
      const active = isActiveRunStatus(status);
      const terminal = isTerminalRunStatus(status);
      expect(active).toBe(ACTIVE_RUN_STATUSES.includes(status));
      expect(terminal).toBe(TERMINAL_RUN_STATUSES.includes(status));
      expect(active && terminal).toBe(false);
      if (active) activeCount += 1;
      else if (terminal) terminalCount += 1;
      else neutralCount += 1;
    }
    expect({ activeCount, terminalCount, neutralCount }).toEqual({ activeCount: 10, terminalCount: 3, neutralCount: 1 });
  });
});
