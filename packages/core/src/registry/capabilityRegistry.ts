import type {
  CapabilityRegistry,
  ComputeProvider,
  DatasetProvider,
  Disposable,
  PluginDiagnosticItem,
  TrainingEngine,
} from '@nova/plugin-sdk';

export class CoreCapabilityRegistry implements CapabilityRegistry {
  private readonly computeProviders = new Map<string, ComputeProvider>();
  private readonly trainingEngines = new Map<string, TrainingEngine>();
  private readonly datasetProviders = new Map<string, DatasetProvider>();
  private readonly diagnostics = new Map<
    string,
    Set<() => Promise<PluginDiagnosticItem[]> | PluginDiagnosticItem[]>
  >();

  registerComputeProvider(provider: ComputeProvider): Disposable {
    if (this.computeProviders.has(provider.id)) {
      throw new Error(`算力提供器 ID「${provider.id}」已被其他活跃插件占用`);
    }
    this.computeProviders.set(provider.id, provider);
    return {
      dispose: () => {
        if (this.computeProviders.get(provider.id) === provider) {
          this.computeProviders.delete(provider.id);
        }
      },
    };
  }

  getComputeProvider(id?: string): ComputeProvider | null {
    if (id) return this.computeProviders.get(id) ?? null;
    const first = this.computeProviders.values().next();
    return first.done ? null : first.value;
  }

  listComputeProviders(): ComputeProvider[] {
    return Array.from(this.computeProviders.values());
  }

  registerTrainingEngine(engine: TrainingEngine): Disposable {
    if (this.trainingEngines.has(engine.id)) {
      throw new Error(`训练器引擎 ID「${engine.id}」已被其他活跃插件占用`);
    }
    this.trainingEngines.set(engine.id, engine);
    return {
      dispose: () => {
        if (this.trainingEngines.get(engine.id) === engine) {
          this.trainingEngines.delete(engine.id);
        }
      },
    };
  }

  getTrainingEngine(id: string): TrainingEngine | null {
    return this.trainingEngines.get(id) ?? null;
  }

  listTrainingEngines(): TrainingEngine[] {
    return Array.from(this.trainingEngines.values());
  }

  registerDatasetProvider(provider: DatasetProvider): Disposable {
    if (this.datasetProviders.has(provider.id)) {
      throw new Error(`数据集提供器 ID「${provider.id}」已被其他活跃插件占用`);
    }
    this.datasetProviders.set(provider.id, provider);
    return {
      dispose: () => {
        if (this.datasetProviders.get(provider.id) === provider) {
          this.datasetProviders.delete(provider.id);
        }
      },
    };
  }

  getDatasetProvider(id?: string): DatasetProvider | null {
    if (id) return this.datasetProviders.get(id) ?? null;
    const first = this.datasetProviders.values().next();
    return first.done ? null : first.value;
  }

  listDatasetProviders(): DatasetProvider[] {
    return Array.from(this.datasetProviders.values());
  }

  registerDiagnostic(
    pluginId: string,
    fn: () => Promise<PluginDiagnosticItem[]> | PluginDiagnosticItem[],
  ): Disposable {
    let bucket = this.diagnostics.get(pluginId);
    if (!bucket) {
      bucket = new Set();
      this.diagnostics.set(pluginId, bucket);
    }
    bucket.add(fn);
    return {
      dispose: () => {
        bucket?.delete(fn);
        if (bucket && bucket.size === 0) {
          this.diagnostics.delete(pluginId);
        }
      },
    };
  }

  async collectDiagnostics(): Promise<PluginDiagnosticItem[]> {
    const tasks: Promise<PluginDiagnosticItem[]>[] = [];
    for (const [pluginId, bucket] of this.diagnostics.entries()) {
      for (const fn of bucket) {
        tasks.push(
          Promise.resolve()
            .then(() => fn())
            .then((items) =>
              items.map((item) => ({
                ...item,
                id: item.id.startsWith(`${pluginId}:`) ? item.id : `${pluginId}:${item.id}`,
              })),
            )
            .catch((err) => [
              {
                id: `${pluginId}:diagnostic-error`,
                label: `插件诊断异常 (${pluginId})`,
                ok: false,
                severity: 'warning',
                detail: err instanceof Error ? err.message : String(err),
              },
            ]),
        );
      }
    }
    const settled = await Promise.all(tasks);
    return settled.flat();
  }
}
