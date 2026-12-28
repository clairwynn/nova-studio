import type { TrainingPlanOptions, TrainingPlanV3 } from '@stelaxis/plugin-sdk';
import { validateTrainConfig } from '../config/validation.js';
import type { RuntimeServices } from './jobFiles.js';

export function prepareTraining(input: unknown, services: RuntimeServices, opts: TrainingPlanOptions = {}): TrainingPlanV3 {
  const first = validateTrainConfig(input, opts);
  const pack = first.config?.mode === 'engine'
    ? services.packs.resolveForTrainingSync(first.config.modelPackId).meta : undefined;
  const report = pack ? validateTrainConfig(input, { ...opts, modelPack: pack }) : first;
  if (!report.ok || !report.config || !report.estimate) {
    const issue = report.errors[0];
    throw new Error(issue ? issue.field + ' · ' + issue.fact : '训练配置无效');
  }
  const c = report.config;
  services.approvals.check(c);
  const engine = c.mode === 'engine' ? c : undefined;
  return {
    mode: c.mode, config: c, jobName: c.jobName, modelPackId: engine?.modelPackId ?? 'script',
    datasets: c.datasets, triggerWord: c.triggerWord, horizonMode: c.horizonMode, steps: c.steps, epochs: c.epochs,
    learningRate: c.optimizer.lr, loraRank: c.network.linearDim, batchSize: c.batchSize, gradAccum: c.gradAccum,
    saveEvery: engine?.saving.saveEverySteps ?? 0, saveState: !!engine?.saving.saveState,
    disableSampling: !engine?.sampling.enabled, cacheTextEmbeddings: !!engine?.caching.cacheTextEmbeddings,
    initWeightsPath: c.initWeightsPath, resumeStatePath: c.resumeStatePath, risks: report.risks, estimate: report.estimate,
  };
}
