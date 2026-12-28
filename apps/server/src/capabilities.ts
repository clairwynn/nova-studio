import type { FastifyInstance } from 'fastify';
import type { CoreCapabilityRegistry } from '@stelaxis/core';
import type { TrainingEngine } from '@stelaxis/plugin-sdk';

interface TrainingEngineCapability {
  id: string; displayName: string; description: string;
  supportsModelProfiles: boolean; supportsModelPacks: boolean; supportsLiveControl: boolean; versionInfo: Awaited<ReturnType<TrainingEngine['getVersionInfo']>>;
}

export function registerCapabilities(app: FastifyInstance, registry: CoreCapabilityRegistry): void {
  app.get('/api/core/capabilities', async () => {
    const engines = registry.listTrainingEngines();
    const settled = await Promise.allSettled(engines.map(async (e): Promise<TrainingEngineCapability> => ({
      id: e.id, displayName: e.displayName, description: e.description,
      supportsModelPacks: typeof e.listModelPacks === 'function',
      supportsLiveControl: typeof e.buildControlCommandScript === 'function',
      supportsModelProfiles: typeof e.listModelProfiles === 'function', versionInfo: await e.getVersionInfo(),
    })));
    const trainingEngines = settled.filter((r): r is PromiseFulfilledResult<TrainingEngineCapability> => r.status === 'fulfilled').map((r) => r.value);
    const datasetProviders = registry.listDatasetProviders();
    const storageProviders = registry.listStorageProviders();
    const workflowPorts = registry.listWorkflowPorts();
    return {
      computeProviders: registry.listComputeProviders().map((p) => ({
        id: p.id, displayName: p.displayName, supportsStorageMount: Boolean(p.mountStorage), supportsDirTransfer: Boolean(p.packAndUploadDir && p.downloadAndExtractDir),
      })),
      trainingEngines,
      datasetTaggers: registry.listDatasetTaggerProviders().map(({ id }) => ({ id })),
      datasetCollectors: registry.listDatasetCollectorProviders().map(({ id }) => ({ id })),
      comfyWorkloads: registry.listComfyWorkloads().map(({ id }) => ({ id })),
      datasetProviders: datasetProviders.map((d) => ({ id: d.id })),
      storageProviders: storageProviders.map((s) => ({ id: s.id, displayName: s.displayName })),
      workflowPorts: workflowPorts.map((w) => ({ id: w.id })),
      hasDatasetProvider: datasetProviders.length > 0, hasStorageProvider: storageProviders.length > 0, hasWorkflowPort: workflowPorts.length > 0,
    };
  });
}
