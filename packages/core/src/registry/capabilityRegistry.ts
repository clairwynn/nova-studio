import type {
  CapabilityRegistry,
  ComputeProvider,
  DatasetProvider,
  Disposable,
  PluginDiagnosticItem,
  StorageCloudProvider,
  TrainingEngine,
  TrainingWorkloadPort,
  WorkflowAutomationPort,
} from '@stelaxis/plugin-sdk';
import { RunCapabilityOwnership, type RunCapabilityKind, type RunCapabilityReference } from './runCapabilityOwnership.js';
import { createDiagnosticErrorItem, formatDiagnosticError, runDiagnosticCallback, type DiagnosticCallback } from './registryDiagnostics.js';
import type { ComfyWorkloadPort, DatasetTaggerProvider, DatasetCollectorProvider } from '@stelaxis/plugin-sdk';
import { ResourceReferenceRegistry } from './resourceReferences.js';

export class CoreCapabilityRegistry extends ResourceReferenceRegistry implements CapabilityRegistry {
  private readonly computeProviders = new Map<string, ComputeProvider>();
  private readonly trainingEngines = new Map<string, TrainingEngine>();
  private readonly datasetProviders = new Map<string, DatasetProvider>();
  private readonly storageProviders = new Map<string, StorageCloudProvider>();
  private readonly workflowPorts = new Map<string, WorkflowAutomationPort>();
  private readonly trainingWorkloads = new Map<string, TrainingWorkloadPort>();
  private readonly taggers = new Map<string, DatasetTaggerProvider>();
  private readonly collectors = new Map<string, DatasetCollectorProvider>();
  private readonly comfyWorkloads = new Map<string, ComfyWorkloadPort>();
  private readonly diagnostics = new Map<string, Set<DiagnosticCallback>>();
  private readonly runOwners = new RunCapabilityOwnership();

  private registerUnique<T extends { id: string }>(
    map: Map<string, T>, item: T, label: string, owner?: { pluginId: string; kind: RunCapabilityKind },
  ): Disposable {
    const id = item.id;
    if (map.has(id)) {
      throw new Error(`${label} ID「${id}」已被其他活跃插件占用`);
    }
    map.set(id, item);
    const releaseOwner = owner && this.runOwners.claim(owner.kind, id, owner.pluginId);
    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (map.get(id) === item) {
          map.delete(id);
          releaseOwner?.();
        }
      },
    };
  }

  referencesForRunDependency(pluginId: string): RunCapabilityReference[] {
    return this.runOwners.references(pluginId);
  }

  private getOrFirst<T>(map: Map<string, T>, id?: string): T | null {
    if (id) return map.get(id) ?? null;
    const first = map.values().next();
    return first.done ? null : first.value;
  }

  registerComputeProvider(provider: ComputeProvider, pluginId?: string): Disposable {
    return this.registerUnique(this.computeProviders, provider, '算力提供器', pluginId ? { pluginId, kind: 'compute' } : undefined);
  }
  getComputeProvider(id?: string): ComputeProvider | null { return this.getOrFirst(this.computeProviders, id); }
  listComputeProviders(): ComputeProvider[] { return Array.from(this.computeProviders.values()); }

  registerTrainingEngine(engine: TrainingEngine, pluginId?: string): Disposable {
    return this.registerUnique(this.trainingEngines, engine, '训练器引擎', pluginId ? { pluginId, kind: 'engine' } : undefined);
  }
  getTrainingEngine(id: string): TrainingEngine | null { return this.trainingEngines.get(id) ?? null; }
  listTrainingEngines(): TrainingEngine[] { return Array.from(this.trainingEngines.values()); }

  registerDatasetProvider(provider: DatasetProvider, pluginId?: string): Disposable {
    return this.registerUnique(this.datasetProviders, provider, '数据集提供器', pluginId ? { pluginId, kind: 'dataset' } : undefined);
  }
  getDatasetProvider(id?: string): DatasetProvider | null { return this.getOrFirst(this.datasetProviders, id); }
  listDatasetProviders(): DatasetProvider[] { return Array.from(this.datasetProviders.values()); }

  registerStorageProvider(provider: StorageCloudProvider, pluginId?: string): Disposable {
    return this.registerUnique(this.storageProviders, provider, '存储提供器', pluginId ? { pluginId, kind: 'storage' } : undefined);
  }
  getStorageProvider(id?: string): StorageCloudProvider | null { return this.getOrFirst(this.storageProviders, id); }
  listStorageProviders(): StorageCloudProvider[] { return Array.from(this.storageProviders.values()); }

  registerWorkflowPort(port: WorkflowAutomationPort): Disposable {
    return this.registerUnique(this.workflowPorts, port, '工作流端口');
  }
  getWorkflowPort(id?: string): WorkflowAutomationPort | null { return this.getOrFirst(this.workflowPorts, id); }
  listWorkflowPorts(): WorkflowAutomationPort[] { return Array.from(this.workflowPorts.values()); }

  registerTrainingWorkload(port: TrainingWorkloadPort): Disposable {
    return this.registerUnique(this.trainingWorkloads, port, '训练工作负载');
  }
  getTrainingWorkload(id?: string): TrainingWorkloadPort | null { return this.getOrFirst(this.trainingWorkloads, id); }
  listTrainingWorkloads(): TrainingWorkloadPort[] { return Array.from(this.trainingWorkloads.values()); }

  registerDatasetTaggerProvider(item: DatasetTaggerProvider): Disposable {
    return this.registerUnique(this.taggers, item, '打标服务');
  }
  getDatasetTaggerProvider(id?: string): DatasetTaggerProvider | null { return this.getOrFirst(this.taggers, id); }
  listDatasetTaggerProviders(): DatasetTaggerProvider[] { return Array.from(this.taggers.values()); }

  registerDatasetCollectorProvider(item: DatasetCollectorProvider): Disposable {
    return this.registerUnique(this.collectors, item, '采集服务');
  }
  getDatasetCollectorProvider(id?: string): DatasetCollectorProvider | null { return this.getOrFirst(this.collectors, id); }
  listDatasetCollectorProviders(): DatasetCollectorProvider[] { return Array.from(this.collectors.values()); }

  registerComfyWorkload(item: ComfyWorkloadPort): Disposable {
    return this.registerUnique(this.comfyWorkloads, item, 'ComfyUI 工作负载');
  }
  getComfyWorkload(id?: string): ComfyWorkloadPort | null { return this.getOrFirst(this.comfyWorkloads, id); }
  listComfyWorkloads(): ComfyWorkloadPort[] { return Array.from(this.comfyWorkloads.values()); }

  registerDiagnostic(pluginId: string, fn: DiagnosticCallback): Disposable {
    let bucket = this.diagnostics.get(pluginId);
    if (!bucket) {
      bucket = new Set();
      this.diagnostics.set(pluginId, bucket);
    }
    bucket.add(fn);
    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        bucket.delete(fn);
        if (this.diagnostics.get(pluginId) === bucket && bucket.size === 0) {
          this.diagnostics.delete(pluginId);
        }
      },
    };
  }

  async collectDiagnostics(): Promise<PluginDiagnosticItem[]> {
    const entries: Array<{ pluginId: string; fn: DiagnosticCallback }> = [];
    for (const [pluginId, bucket] of this.diagnostics.entries()) {
      for (const fn of bucket) {
        entries.push({ pluginId, fn });
      }
    }
    const settled = await Promise.allSettled(
      entries.map(({ pluginId, fn }) => runDiagnosticCallback(pluginId, fn)),
    );
    const results: PluginDiagnosticItem[] = [];
    for (let i = 0; i < settled.length; i += 1) {
      const outcome = settled[i];
      const entry = entries[i];
      if (!outcome || !entry) continue;
      if (outcome.status === 'fulfilled') {
        results.push(...outcome.value);
      } else {
        results.push(createDiagnosticErrorItem(entry.pluginId, formatDiagnosticError(outcome.reason)));
      }
    }
    return results;
  }
}
