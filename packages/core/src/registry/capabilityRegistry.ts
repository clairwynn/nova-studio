import type {
  CapabilityRegistry,
  ComputeProvider,
  DatasetProvider,
  Disposable,
  TrainingEngine,
} from '@nova/plugin-sdk';

export class CoreCapabilityRegistry implements CapabilityRegistry {
  private readonly computeProviders = new Map<string, ComputeProvider>();
  private readonly trainingEngines = new Map<string, TrainingEngine>();
  private datasetProvider: DatasetProvider | null = null;

  registerComputeProvider(provider: ComputeProvider): Disposable {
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
    this.datasetProvider = provider;
    return {
      dispose: () => {
        if (this.datasetProvider === provider) {
          this.datasetProvider = null;
        }
      },
    };
  }

  getDatasetProvider(): DatasetProvider | null {
    return this.datasetProvider;
  }
}
