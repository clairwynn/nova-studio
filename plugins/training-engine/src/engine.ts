import fs from 'node:fs';
import path from 'node:path';
import type {
  TrainJobSpec, TrainingEngine, TrainingEngineV3Extensions, TrainingRecipe,
} from '@stelaxis/plugin-sdk';
import { trainingDiagnostic } from './telemetry/diagnostics.js';
import { createTelemetryParser, parseLogLine, parseTelemetryLine } from './telemetry/parser.js';
import { buildControlCommandScript, buildGracefulStopScript, buildSampleScript } from './control/controlCommands.js';
import { buildInstallScript, buildLaunchBundle, buildLaunchScript, buildProbeScript } from './runtime/launchScript.js';
import { buildJobFiles, type RuntimeServices } from './runtime/jobFiles.js';
import { checkedContext, ENGINE_ID, ENGINE_VERSION } from './runtime/security.js';
import { prepareTraining } from './runtime/plan.js';
import { parseTrainConfig } from './config/schema.js';

export function engineStatus(pluginRoot: string) {
  const root = path.join(pluginRoot, 'runtime', 'stelaxis_train');
  const modules = ['cli.py', 'trainer.py', 'training_session.py'];
  const missing = modules.filter((name) => {
    const item = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
    return !item?.isFile() || item.isSymbolicLink() || item.size === 0;
  });
  const commit = process.env.STELAXIS_BUILD_COMMIT;
  return {
    version: ENGINE_VERSION,
    commit: commit && /^[a-f\d]{40}$/i.test(commit) ? commit : null,
    python: '>=3.10',
    runtimePresent: !missing.length,
    missing,
  };
}

type Engine = TrainingEngine & TrainingEngineV3Extensions & {
  supportsOneStepSmoke: boolean;
  smokeCapability: 'one_step_train';
  supportsOneStepSmokeForSpec(spec: TrainJobSpec): boolean;
  createTelemetryParser: typeof createTelemetryParser;
  trainingDiagnostic: typeof trainingDiagnostic;
  buildInspectScript: NonNullable<TrainingEngine['buildSmokeTestScript']>;
};

export function createTrainingEngine(services: RuntimeServices): Engine {
  const { packs, pluginRoot } = services;
  return {
    id: ENGINE_ID,
    displayName: '训练引擎',
    description: '内置训练器、模型包与自定义脚本',
    get supportsOneStepSmoke() { return engineStatus(pluginRoot).runtimePresent; },
    smokeCapability: 'one_step_train',
    supportsOneStepSmokeForSpec(spec) {
      if (!this.supportsOneStepSmoke) return false;
      try { return parseTrainConfig(spec.extraConfig.stelaxisV3).mode === 'engine'; } catch { return false; }
    },
    async getVersionInfo() {
      return { mode: 'pinned', pinnedRef: engineStatus(pluginRoot).commit ?? ENGINE_VERSION };
    },
    prepareTraining: (config, options) => prepareTraining(config, services, options),
    verifiedModel:async(id,packId,signal)=>{
      if(!services.reviews)throw new Error('本机模型检查不可用');
      return services.reviews.inventory(id,packId,signal);
    },
    listModelPacks: () => packs.listModelPacks(),
    importModelPack: (source) => packs.importModelPack(source),
    deleteModelPack: (id) => packs.deleteModelPack(id),
    checkModelPackUpdates: () => packs.checkModelPackUpdates(),
    // v2 requires a positive measured L4 speed. Never fabricate one for an unmeasured pack.
    async listRecipes(): Promise<TrainingRecipe[]> {
      const all = await packs.listModelPacks();
      return all.flatMap((pack) => pack.estimatedSecPerStepL4 === null ? [] : [{
        id: pack.id, engineId: ENGINE_ID, name: pack.name, description: pack.family, modelArch: pack.family,
        recommendedGpu: pack.defaultHardware, minVramGb: pack.vram.minVramGb,
        estimatedSecPerStepL4: pack.estimatedSecPerStepL4, isBuiltin: pack.isBuiltin === true,
        schemaVersion: 1 as const, defaultConfig: { modelPackId: pack.id }, advancedFields: [], warnings: [],
      }]);
    },
    async importRecipe() { throw new Error('训练引擎只接受 V3 模型包'); },
    resolveCheckpointRemoteDir: (_spec, ctx) => checkedContext(ctx).remoteRunDir + '/resume',
    buildLaunchBundle: (spec, ctx) => buildLaunchBundle(spec, ctx, services),
    buildJobFiles: (spec, ctx) => buildJobFiles(spec, ctx, services),
    buildInstallScript: (ctx, spec) => buildInstallScript(ctx, spec, services),
    buildLaunchScript: (spec, ctx) => buildLaunchScript(spec, ctx, services),
    buildSmokeTestScript: (spec, ctx) => buildProbeScript(spec, ctx, services, 'smoke'),
    buildInspectScript: (spec, ctx) => buildProbeScript(spec, ctx, services, 'inspect'),
    buildControlCommandScript,
    buildGracefulStopScript,
    buildOnDemandSampleScript: buildSampleScript,
    parseTelemetryLine, parseLogLine, createTelemetryParser, trainingDiagnostic,
  };
}
