import path from 'node:path';
import type { RunRecord } from '@stelaxis/plugin-sdk';
import {
  classifyArtifactPath, isResumeInputSameBaseName, isValidWeightFingerprint, normalizeArtifactRelPath, parseWeightStep,
  resolveResumeInputFingerprint, type WeightFingerprint,
} from './artifactPolicy.js';
import type { ExcludedWeightFingerprint } from './deliveryChunked.js';
import type { ActiveRunControl, TrainerRunMetrics } from './monitor.js';
import type { ScriptWeights } from './v3/scriptArtifacts.js';

export interface GracefulWeightPolicy {
  step: number;
  knownBeforeStop: string[];
  expectedCheckpoint: string;
  gracefulExitConfirmed: boolean;
}

export interface DeliveryRequirements {
  version: 1;
  requireCompleteDelivery: boolean;
  remoteOutputDir: string;
  remoteRunDir?: string;
  localOutputDir: string;
  driveOutputDir?: string;
  completedStep: number;
  gracefulWeightPolicy?: GracefulWeightPolicy;
  expectedSamplePaths: string[];
  resumeInputFingerprint: WeightFingerprint | null;
  excludeWeightFingerprints: readonly ExcludedWeightFingerprint[];
}

const positiveStep = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
const basename = (p: string): string => path.posix.basename(normalizeArtifactRelPath(p)).toLowerCase();
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');
const isPathString = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && !/[\0\r\n]/.test(value);
const isOptionalPath = (value: unknown): boolean => value === undefined || isPathString(value);
const isSafeStep = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function buildGracefulWeightPolicy(run: RunRecord, latestRun: RunRecord, ctrl: ActiveRunControl): GracefulWeightPolicy | undefined {
  if (!ctrl.gracefulStopRequested) return undefined;
  const currentCheckpoint = (latestRun.metrics as TrainerRunMetrics | undefined)?.latestCheckpoint;
  const previousCheckpoint = (run.metrics as TrainerRunMetrics | undefined)?.latestCheckpoint;
  const expected = typeof currentCheckpoint === 'string' && currentCheckpoint
    ? currentCheckpoint : typeof previousCheckpoint === 'string' ? previousCheckpoint : '';
  return {
    step: Math.max(positiveStep(run.metrics?.step), positiveStep(latestRun.metrics?.step), positiveStep(ctrl.gracefulStopStep)),
    knownBeforeStop: Array.from(ctrl.preGracefulCheckpoints ?? [], basename).filter(Boolean),
    expectedCheckpoint: basename(expected),
    gracefulExitConfirmed: ctrl.gracefulStopOutcome === 'exited_gracefully' || ctrl.gracefulStopSucceeded === true || ctrl.gracefulStopCommandSent === true,
  };
}

export async function buildDeliveryRequirements(opts: {
  run: RunRecord;
  ctrl: ActiveRunControl;
  requireCompleteDelivery?: boolean;
  remoteOutputDir: string;
  remoteRunDir?: string;
  localOutputDir: string;
  driveOutputDir?: string;
  gracefulWeightPolicy?: GracefulWeightPolicy;
  resumeInputFingerprint?: WeightFingerprint | null;
  excludeWeightFingerprints?: readonly ExcludedWeightFingerprint[];
}): Promise<DeliveryRequirements> {
  const { run, ctrl } = opts;
  const native = run.engineId === 'stelaxis.training-engine';
  const expectedSamplePaths = Array.from(new Set([
    ...Array.from(ctrl.sampleDedupeSet ?? []),
    ...(run.metrics?.samples ?? []).map((sample) => sample.remotePath),
  ])).filter(isPathString).filter(file => !native || file.startsWith(opts.remoteOutputDir + '/'));
  return {
    version: 1,
    requireCompleteDelivery: opts.requireCompleteDelivery !== false,
    remoteOutputDir: opts.remoteOutputDir,
    remoteRunDir: opts.remoteRunDir ?? run.remoteRunDir ?? undefined,
    localOutputDir: path.resolve(opts.localOutputDir),
    driveOutputDir: opts.driveOutputDir,
    completedStep: positiveStep(run.metrics?.step) || (native ? 0 : positiveStep(run.config?.steps)),
    gracefulWeightPolicy: opts.gracefulWeightPolicy ?? buildGracefulWeightPolicy(run, run, ctrl),
    expectedSamplePaths,
    resumeInputFingerprint: opts.resumeInputFingerprint !== undefined
      ? opts.resumeInputFingerprint : await resolveResumeInputFingerprint(run, ctrl.resumeInputFingerprint),
    excludeWeightFingerprints: opts.excludeWeightFingerprints ?? [],
  };
}

function isExcludedWeightFingerprint(value: unknown): value is ExcludedWeightFingerprint {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return positiveStep(candidate.size) > 0 && typeof candidate.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(candidate.sha256)
    && isOptionalPath(candidate.relPath);
}

export function isDeliveryRequirements(value: unknown): value is DeliveryRequirements {
  if (!value || typeof value !== 'object') return false;
  const data = value as Record<string, unknown>;
  return data.version === 1 && typeof data.requireCompleteDelivery === 'boolean'
    && isPathString(data.remoteOutputDir) && isOptionalPath(data.remoteRunDir)
    && isPathString(data.localOutputDir) && path.isAbsolute(data.localOutputDir) && isOptionalPath(data.driveOutputDir)
    && isSafeStep(data.completedStep) && isStringList(data.expectedSamplePaths) && data.expectedSamplePaths.every(isPathString)
    && (data.resumeInputFingerprint === null || isValidWeightFingerprint(data.resumeInputFingerprint))
    && Array.isArray(data.excludeWeightFingerprints) && data.excludeWeightFingerprints.every(isExcludedWeightFingerprint)
    && (data.gracefulWeightPolicy === undefined || isGracefulWeightPolicy(data.gracefulWeightPolicy));
}

function isGracefulWeightPolicy(value: unknown): value is GracefulWeightPolicy {
  if (!value || typeof value !== 'object') return false;
  const data = value as Record<string, unknown>;
  return isSafeStep(data.step) && isStringList(data.knownBeforeStop)
    && typeof data.expectedCheckpoint === 'string' && typeof data.gracefulExitConfirmed === 'boolean';
}

export function selectDeliveryWeights(candidates: readonly string[], requirements: DeliveryRequirements, scriptWeights?:ScriptWeights): string[] {
  const weights = candidates.filter((rel) => classifyArtifactPath(rel).ok||scriptWeights?.has(rel));
  const weightStep=(file:string)=>parseWeightStep(scriptWeights?.has(file)?file.slice(0,-path.posix.extname(file).length)+'.pt':file);
  const graceful = requirements.gracefulWeightPolicy;
  if (!graceful) {
    if (!requirements.requireCompleteDelivery) return weights;
    return weights.filter((rel) => (weightStep(rel) ?? requirements.completedStep) >= requirements.completedStep
      || Boolean(requirements.resumeInputFingerprint && isResumeInputSameBaseName(rel, requirements.resumeInputFingerprint)));
  }
  const knownBeforeStop = new Set(graceful.knownBeforeStop);
  const expected = graceful.expectedCheckpoint;
  const expectedStep = parseWeightStep(expected);
  const expectCheckpoint = Boolean(expected) && !knownBeforeStop.has(expected)
    && (expectedStep === undefined || expectedStep >= graceful.step);
  const requiredStep = Math.max(graceful.step, expectCheckpoint ? expectedStep ?? 0 : 0);
  const hasExpected = expectCheckpoint && weights.some((rel) => basename(rel) === expected);
  return weights.filter((rel) => {
    if (knownBeforeStop.has(basename(rel))) return false;
    const step = weightStep(rel);
    return step === undefined
      ? graceful.gracefulExitConfirmed && (!expectCheckpoint || hasExpected)
      : step >= requiredStep;
  });
}
