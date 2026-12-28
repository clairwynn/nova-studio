import { isPlainRecord } from './requestSchemas.js';
import type { RemoteTrainContext, RunRecord } from '@stelaxis/plugin-sdk';
import type { ActiveRunControl, TrainerRunMetrics } from './monitor.js';

export function buildRemoteCtx(run: RunRecord, ctrl: ActiveRunControl, remoteRunDir: string): RemoteTrainContext {
  const driveOutputDir = ctrl.driveOutputDir ?? (typeof run.config?.driveOutputDir === 'string' ? run.config.driveOutputDir : undefined);
  return {
    runId: run.id, remoteRunDir, driveOutputDir,
    remoteDatasetDir: ctrl.remoteDatasetDir ?? `${remoteRunDir}/dataset`,
    remoteOutputDir: ctrl.remoteOutputDir ?? `${remoteRunDir}/output`,
    remoteSecretsPath: ctrl.remoteSecretsPath ?? `${remoteRunDir}/secrets.env`,
  };
}

export function recordPreGracefulSnapshot(run: RunRecord, ctrl: ActiveRunControl): void {
  const metrics = run.metrics as TrainerRunMetrics | undefined;
  ctrl.gracefulStopStep = typeof metrics?.step === 'number' && Number.isFinite(metrics.step) ? metrics.step : undefined;
  const pre = ctrl.preGracefulCheckpoints ?? new Set<string>();
  const ckpt = typeof metrics?.latestCheckpoint === 'string' ? metrics.latestCheckpoint.trim() : '';
  if (ckpt) {
    pre.add(ckpt);
    const base = ckpt.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
    if (base && base !== '.' && base !== '..') pre.add(base);
  }
  ctrl.preGracefulCheckpoints = pre;
}

export function pickDefaultSamplePrompt(run: RunRecord): string {
  const cfg = isPlainRecord(run.config) ? run.config : {};
  const extra = isPlainRecord(cfg.extraConfig) ? cfg.extraConfig : {};
  const list = Array.isArray(cfg.samplePrompts) ? cfg.samplePrompts : Array.isArray(extra.samplePrompts) ? extra.samplePrompts : [];
  const first = list.find((x): x is string => typeof x === 'string' && x.trim().length > 0);
  return first ? first.trim() : '';
}
