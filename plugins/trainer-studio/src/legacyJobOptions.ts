import { INTERNAL_RESUME_FINGERPRINT_KEY } from './artifactPolicy.js';
import { INTERNAL_SMOKE_PROBE_ID_KEY } from './preflightTypes.js';
import type { StartTrainPayload } from './validator.js';

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const STRIPPED_EXTRA_KEYS: ReadonlySet<string> = new Set([
  'qtype', 'resumeCheckpointPath', 'disableSampling', 'cacheTextEmbeddings',
  INTERNAL_RESUME_FINGERPRINT_KEY, 'resumeInputFingerprint', INTERNAL_SMOKE_PROBE_ID_KEY,
]);
const ESTIMATE_KEYS: readonly (keyof StartTrainPayload)[] = [
  'steps', 'learningRate', 'loraRank', 'resolution', 'batchSize', 'gradAccum', 'saveEvery',
  'optimizer', 'scheduler', 'dtype', 'seed', 'quantizeMode', 'quantize', 'cacheTextEmbeddings',
  'gradientCheckpointing', 'disableSampling', 'sampleEvery', 'samplePrompts', 'resumeCheckpointPath', 'modelNameOrPath',
];
const ENGINE_EXTRA_KEYS = [
  'optimizer', 'scheduler', 'dtype', 'quantize', 'quantizeMode',
  'gradientCheckpointing', 'sampleEvery', 'samplePrompts', 'noiseScheduler', 'quantizeTe',
] as const;

export function mergeStartConfigForEstimate(payload: StartTrainPayload): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload.extraConfig)) if (!FORBIDDEN_KEYS.has(k) && k !== INTERNAL_SMOKE_PROBE_ID_KEY) merged[k] = v;
  for (const k of ESTIMATE_KEYS) if (payload[k] !== undefined) merged[k] = payload[k];
  return merged;
}

export function buildEngineExtraConfig(resolvedConfig: Record<string, unknown>, payload: StartTrainPayload): Record<string, unknown> {
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload.extraConfig)) if (!FORBIDDEN_KEYS.has(k) && !STRIPPED_EXTRA_KEYS.has(k)) extra[k] = v;
  for (const k of ENGINE_EXTRA_KEYS) if (resolvedConfig[k] !== undefined) extra[k] = resolvedConfig[k];
  if (resolvedConfig.seed !== undefined) extra.seed = resolvedConfig.seed; else delete extra.seed;
  const explicitModel = typeof resolvedConfig.modelNameOrPath === 'string' ? resolvedConfig.modelNameOrPath.trim() : '';
  if (explicitModel) extra.modelNameOrPath = explicitModel; else delete extra.modelNameOrPath;
  if (payload.useCloudCache !== undefined) extra.useCloudCache = payload.useCloudCache;
  if (payload.preferMirror !== undefined) extra.preferMirror = payload.preferMirror;
  for (const k of STRIPPED_EXTRA_KEYS) delete extra[k];
  return extra;
}
