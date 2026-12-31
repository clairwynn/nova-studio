import { createHash } from 'node:crypto';
import type { RemoteFilePayload, RemoteTrainContext, TrainJobSpec } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import { validateTrainConfig, type StelaxisTrainConfig } from '../config/index.js';
import { ExecutionApprovals } from '../hooks/hookRunner.js';
import { type ModelPackStore, type TrainingPackSnapshot } from '../packs/packStore.js';
import { BUILTIN_TEMPLATES, DEBUG_TEMPLATE } from '../scriptMode/builtinTemplates.js';
import { scriptInputs } from '../scriptMode/configInputs.js';
import { scriptEnvironment } from '../scriptMode/envBuilder.js';
import { bundleRuntime, bundleRuntimeAsync, type RuntimePack } from './bundle.js';
import type { ModelReviews } from './modelReview.js';
import { HOST_RUNNER } from './runner.js';
import { ENGINE_ID, checkedContext, remotePath } from './security.js';

const roles = z.enum([
  'transformer', 'unet', 'repo', 'vae', 'text_encoder', 'text_encoder_2',
  'tokenizer', 't5_tokenizer', 'text_conditioner', 'llm_adapter', 'scheduler', 'auxiliary',
]);
const resolved = z.record(roles, remotePath).refine((value) =>
  [value.transformer, value.repo, value.unet].filter(Boolean).length === 1, '缺少底模或存在多个主干');

export interface RuntimeServices {
  pluginRoot: string;
  packs: ModelPackStore;
  approvals: ExecutionApprovals;
  reviews?: ModelReviews;
}

export function readJob(spec: TrainJobSpec, ctx: RemoteTrainContext, services: RuntimeServices): StelaxisTrainConfig {
  checkedContext(ctx);
  if (spec.engineId !== ENGINE_ID || spec.runId !== ctx.runId) throw new Error('训练任务与执行上下文不匹配');
  const result = validateTrainConfig(spec.extraConfig.stelaxisV3);
  if (!result.ok || !result.config) throw new Error('缺少有效的 V3 训练参数');
  const config = result.config;
  services.approvals.check(config);
  const root = ctx.remoteRunDir;
  if (config.initWeightsPath || config.resumeStatePath) {
    const resume = remotePath.parse(spec.resumeCheckpointPath);
    if (!resume.startsWith(root + '/resume/') && resume !== root + '/resume') throw new Error('断点未上传到当前任务');
    if (config.initWeightsPath) config.initWeightsPath = resume;
    else config.resumeStatePath = resume;
  } else if (spec.resumeCheckpointPath) throw new Error('断点与 V3 草稿不一致');
  if (config.mode === 'engine') {
    const { meta } = services.packs.resolveForTrainingSync(config.modelPackId);
    if (!validateTrainConfig(config, { modelPack: meta }).ok) throw new Error('模型包与训练参数不兼容');
    config.assets = [];
    config.modelOverridePath = '';
    if (config.caching.cacheDirOverride) remotePath.parse(config.caching.cacheDirOverride);
  }
  config.datasets = config.datasets.map((item, i) => ({
    ...item, localPath: ctx.remoteDatasetDir + (config.datasets.length > 1 ? '/' + i : ''),
  }));
  return config;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function assembleJobFiles(
  spec: TrainJobSpec,
  context: RemoteTrainContext,
  services: RuntimeServices,
  cfg: StelaxisTrainConfig,
  engineBundle?: { snapshot: TrainingPackSnapshot; bundle: RuntimePack },
): RemoteFilePayload[] {
  const files: RemoteFilePayload[] = [];
  const add = (name: string, content: string) => {
    if (content !== HOST_RUNNER && /(?:^|[\s"'])(?:[A-Za-z]:[/\\]|\/(?:Users|home)\/[^/]+\/(?:Documents|Desktop)\/)/.test(content)) {
      throw new Error('任务仍包含本机路径');
    }
    files.push({ remotePath: context.remoteRunDir + '/' + name, content, mode: '0600' });
  };
  const hooks = [...cfg.hooks];
  const base = { mode: cfg.mode, runId: context.runId, hooks };
  add('_stelaxis_host.py', HOST_RUNNER);
  if (cfg.mode === 'engine') {
    const snapshot = engineBundle?.snapshot ?? services.packs.resolveForTrainingSync(cfg.modelPackId);
    const media=snapshot.meta.modality==='image'?undefined:z.array(z.string().regex(/^[0-9a-f]{64}$/))
      .length(cfg.datasets.length).parse(spec.extraConfig.__stelaxisMediaDigests);
    if(media&&(spec.extraConfig.__stelaxisSmokeRequested!==true||typeof spec.extraConfig.stelaxisProofId!=='string'))
      throw new Error('外装数据接口需要权重证明和受控单步试跑');
    const assets = resolved.parse(spec.extraConfig.stelaxisAssets);
    const bundle = engineBundle?.bundle ?? bundleRuntime(services.pluginRoot, { id: snapshot.meta.id, contents: snapshot.contents });
    if (cfg.saving.postExportCommand) {
      hooks.push({ stage: 'post_train', script: cfg.saving.postExportCommand, language: 'bash', timeoutSec: 120, onError: 'abort' });
    }
    const { rawOverride: _source, ...effective } = cfg;
    const config = { ...effective, hooks: [], saving: { ...cfg.saving, postExportCommand: '' } };
    add('runtime.pack', bundle.content);
    add('config.json', JSON.stringify(config));
    add('assets.json', JSON.stringify(assets));
    if (spec.extraConfig.stelaxisProofId !== undefined) {
      if (!services.reviews) throw new Error('模型检查不可用');
      const decision = services.reviews.proof(spec.extraConfig.stelaxisProofId, cfg.modelPackId, snapshot.sha256);
      add('provenance.json', JSON.stringify(decision));
    }
    add('_host_config.json', JSON.stringify({ ...base,
      ...(media?{mediaDigests:media}:{}),
      ...(cfg.optimizer.type.includes('.') ? { approvedOptimizer: cfg.optimizer.type } : {}),
      packDigest: snapshot.sha256, runtimePackSha256: bundle.runtimePackSha256 }));
  } else {
    const { templateId, installScript, launchCommand, stepRegex, lossRegex } = cfg.scriptMode;
    const simulation = templateId === DEBUG_TEMPLATE;
    const inputs = scriptInputs(cfg);
    for (const file of inputs.files) add(file.filename, file.content);
    const defaults = BUILTIN_TEMPLATES.find(item => item.id === templateId)?.scriptMode;
    add('_host_config.json', JSON.stringify({
      ...base, simulation, hooks: simulation ? [] : hooks, extraArgs: cfg.extraArgs,
      env: scriptEnvironment(context, cfg), installScript: simulation ? '' : installScript, launchCommand,
      artifactExtensions: inputs.artifactExtensions,
      logRegex: { stepRegex: stepRegex || defaults?.stepRegex, lossRegex: lossRegex || defaults?.lossRegex },
    }));
  }
  return files;
}

export function buildJobFiles(
  spec: TrainJobSpec, context: RemoteTrainContext, services: RuntimeServices,
): RemoteFilePayload[] {
  const cfg = readJob(spec, context, services);
  return assembleJobFiles(spec, context, services, cfg);
}

export async function buildJobFilesAsync(
  spec: TrainJobSpec, context: RemoteTrainContext, services: RuntimeServices,
): Promise<RemoteFilePayload[]> {
  const cfg = readJob(spec, context, services);
  if (cfg.mode !== 'engine') return assembleJobFiles(spec, context, services, cfg);
  const snapshot = services.packs.resolveForTrainingSync(cfg.modelPackId);
  resolved.parse(spec.extraConfig.stelaxisAssets);
  const bundle = await bundleRuntimeAsync(services.pluginRoot, { id: snapshot.meta.id, contents: snapshot.contents });
  return assembleJobFiles(spec, context, services, cfg, { snapshot, bundle });
}
