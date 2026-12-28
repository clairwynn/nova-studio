import path from 'node:path';
import type { RemoteTrainContext, TrainJobSpec } from '@stelaxis/plugin-sdk';
import {
  buildCustomSmokeTestScript as buildCustomSmokeTestScriptImpl,
  type BuildCustomSmokeOptions,
} from './customSmokeBuilder.js';
import { isSensitiveKey, REDACTED_PLACEHOLDER, redactSecretString, sanitizeForRemoteSpec } from './protocol.js';
import type { CustomScriptTemplate } from './templates.js';

export {
  CUSTOM_SMOKE_ENGINE_ID, CUSTOM_SMOKE_RESULT_PREFIX, CUSTOM_SMOKE_UNSUPPORTED_REASON,
  extractCustomResumeStepHint, INTERNAL_SMOKE_PROBE_ID_KEY,
  resolveCustomSmokeCapability, resolveCustomSmokeProbeId, SMOKE_RESULT_PREFIX,
  type BuildCustomSmokeOptions, type CustomSmokeCapability, type CustomSmokeCapabilityCode,
  type CustomSmokeCapabilityKind, type CustomSmokeState, type CustomSmokeTemplateLike,
} from './customSmokeBuilder.js';

export const STANDARD_ENV_VAR_NAMES = Object.freeze([
  'STELAXIS_RUN_ID', 'STELAXIS_JOB_NAME', 'STELAXIS_DATASET_DIR', 'STELAXIS_OUTPUT_DIR',
  'STELAXIS_MODELS_DIR', 'STELAXIS_TRIGGER_WORD', 'STELAXIS_STEPS', 'STELAXIS_LR',
  'STELAXIS_RANK', 'STELAXIS_RESOLUTION', 'STELAXIS_RESUME_PATH', 'STELAXIS_GRACEFUL_STOP_FILE',
] as const);

const PRIMARY_ASSET_ROLES = ['transformer', 'unet', 'repo', 'lora_base'] as const;
const SECONDARY_ASSET_ROLES: ReadonlySet<string> = new Set(['vae', 'text_encoder', 'text_encoder_2', 'auxiliary']);
const FORBIDDEN_ROLE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_ROLE_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
const UNSAFE_ASSET_PATH_RE = /[\u0000-\u001f\u007f\\;$`"'|&<>()]/;
const MAX_REMOTE_ASSET_PATH_LEN = 1024;

export interface EnvPreviewRequest {
  spec?: Partial<TrainJobSpec>; runCtx?: Partial<RemoteTrainContext>; extraEnv?: Record<string, unknown>;
  runId?: string; jobName?: string; triggerWord?: string; steps?: number; learningRate?: number;
  loraRank?: number; resolution?: number; resumeCheckpointPath?: string; modelsDir?: string;
  resolvedAssetPaths?: Record<string, string>; hfToken?: string; extraConfig?: Record<string, unknown>;
}

export interface EnvPreviewResult {
  env: Record<string, string>; shellExports: string[]; maskedKeys: string[];
  gracefulStopFile: string; storageAvailable: boolean;
}

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function renderCommandTemplate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_m, key: string) => {
    if (!(key in vars)) return '';
    const v = vars[key];
    return typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '0') : shQuote(String(v ?? ''));
  });
}

export function buildCustomInstallScript(defaultScript: string, spec?: TrainJobSpec, template?: CustomScriptTemplate | null): string {
  const raw = spec?.extraConfig?.customInstallScript;
  const override = typeof raw === 'string' && raw.trim() ? raw.trim() : '';
  return `set -euo pipefail\n${override || template?.installScript || defaultScript || 'echo "ready"'}`;
}

export function resolveGracefulStopFile(runCtx: Pick<RemoteTrainContext, 'remoteRunDir'>): string {
  return `${runCtx.remoteRunDir}/.stelaxis_graceful_stop`;
}

export function resolveResumeInputRemoteDir(runCtx: Pick<RemoteTrainContext, 'remoteRunDir'>): string {
  return `${runCtx.remoteRunDir}/resume`;
}

export function resolveRemoteResumePath(
  spec: Pick<TrainJobSpec, 'resumeCheckpointPath'>,
  runCtx: Partial<Pick<RemoteTrainContext, 'remoteRunDir' | 'remoteOutputDir'>>,
): string {
  const raw = typeof spec.resumeCheckpointPath === 'string' ? spec.resumeCheckpointPath.trim() : '';
  if (!raw || raw.includes('\0') || /[\r\n]/.test(raw)) return '';
  if (raw.startsWith('/') && !raw.includes('..') && !raw.includes('\\')) return raw;
  const base = path.posix.basename(raw.replace(/\\/g, '/'));
  if (!base || base === '.' || base === '..') return '';
  const resumeDir = runCtx.remoteRunDir
    ? resolveResumeInputRemoteDir({ remoteRunDir: runCtx.remoteRunDir })
    : runCtx.remoteOutputDir ? `${path.posix.dirname(runCtx.remoteOutputDir)}/resume` : '/content/resume';
  return `${resumeDir}/${base}`;
}

function sanitizeSafeRemoteAssetPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_REMOTE_ASSET_PATH_LEN || !trimmed.startsWith('/')) return null;
  if (trimmed.includes('..') || UNSAFE_ASSET_PATH_RE.test(trimmed)) return null;
  const normalized = trimmed.replace(/\/+$/, '');
  return normalized && !normalized.split('/').includes('.') ? normalized : null;
}

export function extractResolvedAssetPaths(extraConfig?: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const rawMap = extraConfig?.resolvedAssetPaths;
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out;
  const rec = rawMap as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    const role = key.trim();
    if (!role || FORBIDDEN_ROLE_KEYS.has(role) || !SAFE_ROLE_KEY_RE.test(role)) continue;
    const clean = sanitizeSafeRemoteAssetPath(rec[key]);
    if (clean) out[role] = clean;
  }
  return out;
}

function pickPrimaryAssetPath(resolved: Record<string, string>): string | undefined {
  for (const role of PRIMARY_ASSET_ROLES) {
    if (resolved[role]) return resolved[role];
  }
  for (const [role, assetPath] of Object.entries(resolved)) {
    if (!SECONDARY_ASSET_ROLES.has(role)) return assetPath;
  }
  return undefined;
}

function deriveCommonModelsDir(paths: readonly string[], primaryPath?: string): string {
  if (paths.length === 0) return '';
  const dirs = paths.map((p) => path.posix.dirname(p));
  let common = dirs[0]!.split('/').filter(Boolean);
  for (let i = 1; i < dirs.length; i += 1) {
    const segs = dirs[i]!.split('/').filter(Boolean);
    let k = 0;
    while (k < common.length && k < segs.length && common[k] === segs[k]) k += 1;
    common = common.slice(0, k);
    if (common.length === 0) break;
  }
  if (common.length > 0) return `/${common.join('/')}`;
  const fallback = primaryPath ? path.posix.dirname(primaryPath) : dirs[0]!;
  return fallback && fallback !== '/' ? fallback : '';
}

export function resolveModelsDir(
  spec: Pick<TrainJobSpec, 'extraConfig'>,
  hasStorageProvider: boolean,
  resolvedAssets?: Record<string, string>,
): string {
  const raw =
    typeof spec.extraConfig?.modelsDir === 'string'
      ? spec.extraConfig.modelsDir.trim()
      : typeof spec.extraConfig?.resolvedModelsDir === 'string'
        ? spec.extraConfig.resolvedModelsDir.trim()
        : '';
  const cleanExplicit = sanitizeSafeRemoteAssetPath(raw);
  if (cleanExplicit) return cleanExplicit;
  const resolved = resolvedAssets ?? extractResolvedAssetPaths(spec.extraConfig);
  const paths = Object.values(resolved);
  if (paths.length > 0) {
    const derived = deriveCommonModelsDir(paths, pickPrimaryAssetPath(resolved));
    if (derived) return derived;
  }
  return hasStorageProvider ? '/content/models' : '';
}

const toEnvKeyName = (rawKey: string): string =>
  rawKey.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/^_+|_+$/g, '');

const toFiniteOr = (value: unknown, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

export function buildStandardEnvVars(
  spec: TrainJobSpec,
  runCtx: RemoteTrainContext,
  opts?: { hasStorageProvider?: boolean },
): Record<string, string> {
  const resolvedAssets = extractResolvedAssetPaths(spec.extraConfig);
  const primaryModelPath = pickPrimaryAssetPath(resolvedAssets);
  const env: Record<string, string> = {
    STELAXIS_RUN_ID: spec.runId || runCtx.runId, STELAXIS_JOB_NAME: spec.jobName,
    STELAXIS_DATASET_DIR: runCtx.remoteDatasetDir, STELAXIS_OUTPUT_DIR: runCtx.remoteOutputDir,
    STELAXIS_MODELS_DIR: resolveModelsDir(spec, Boolean(opts?.hasStorageProvider), resolvedAssets),
    STELAXIS_TRIGGER_WORD: spec.triggerWord, STELAXIS_STEPS: String(spec.steps),
    STELAXIS_LR: String(spec.learningRate), STELAXIS_RANK: String(spec.loraRank),
    STELAXIS_RESOLUTION: String(spec.resolution), STELAXIS_RESUME_PATH: resolveRemoteResumePath(spec, runCtx),
    STELAXIS_GRACEFUL_STOP_FILE: resolveGracefulStopFile(runCtx), STELAXIS_RUN_DIR: runCtx.remoteRunDir,
    STELAXIS_TRIGGER: spec.triggerWord, STELAXIS_BATCH_SIZE: String(spec.batchSize),
    STELAXIS_GRAD_ACCUM: String(spec.gradAccum), STELAXIS_SAVE_EVERY: String(spec.saveEvery),
  };
  if (primaryModelPath) env.STELAXIS_MODEL_PATH = primaryModelPath;
  for (const [role, assetPath] of Object.entries(resolvedAssets)) {
    const suffix = toEnvKeyName(role);
    if (suffix) env[`STELAXIS_ASSET_${suffix}`] = assetPath;
  }
  return env;
}

export function renderEnvExports(env: Record<string, string>): string[] {
  return Object.entries(env).map(([k, v]) => `export ${k}=${shQuote(v)}`);
}

export function buildRedactedEnvPreview(
  input: EnvPreviewRequest,
  opts?: { hasStorageProvider?: boolean; hasCoreHfToken?: boolean },
): EnvPreviewResult {
  const rawSpec = input.spec ?? {};
  const rawCtx = input.runCtx ?? {};
  const runId = String(rawSpec.runId ?? rawCtx.runId ?? input.runId ?? 'preview-run');
  const remoteRunDir = rawCtx.remoteRunDir || `/content/runs/${runId}`;
  const runCtx: RemoteTrainContext = {
    runId, remoteRunDir,
    remoteDatasetDir: rawCtx.remoteDatasetDir || `${remoteRunDir}/dataset`,
    remoteOutputDir: rawCtx.remoteOutputDir || `${remoteRunDir}/output`,
    remoteSecretsPath: rawCtx.remoteSecretsPath || `${remoteRunDir}/secrets.env`,
    hfToken: rawCtx.hfToken, driveOutputDir: rawCtx.driveOutputDir,
  };
  const extraConfig: Record<string, unknown> = {
    ...(input.extraConfig ?? {}), ...(rawSpec.extraConfig ?? {}),
    ...(input.modelsDir !== undefined ? { modelsDir: input.modelsDir } : {}),
    ...(input.resolvedAssetPaths !== undefined ? { resolvedAssetPaths: input.resolvedAssetPaths } : {}),
  };
  const spec: TrainJobSpec = {
    runId, jobName: String(rawSpec.jobName ?? input.jobName ?? 'custom-job'),
    engineId: 'stelaxis.engine-custom-script', recipeId: String(rawSpec.recipeId ?? 'custom-script-default'),
    datasetId: String(rawSpec.datasetId ?? 'preview-dataset'), datasetName: String(rawSpec.datasetName ?? 'preview-dataset'),
    datasetRemotePath: runCtx.remoteDatasetDir, triggerWord: String(rawSpec.triggerWord ?? input.triggerWord ?? ''),
    steps: toFiniteOr(rawSpec.steps ?? input.steps, 1000), learningRate: toFiniteOr(rawSpec.learningRate ?? input.learningRate, 0.0001),
    loraRank: toFiniteOr(rawSpec.loraRank ?? input.loraRank, 16), batchSize: toFiniteOr(rawSpec.batchSize, 1),
    gradAccum: toFiniteOr(rawSpec.gradAccum, 1), saveEvery: toFiniteOr(rawSpec.saveEvery, 250),
    resolution: toFiniteOr(rawSpec.resolution ?? input.resolution, 1024),
    disableSampling: rawSpec.disableSampling !== false, cacheTextEmbeddings: Boolean(rawSpec.cacheTextEmbeddings),
    resumeCheckpointPath: rawSpec.resumeCheckpointPath ?? input.resumeCheckpointPath, extraConfig,
  };
  const storageAvailable = Boolean(opts?.hasStorageProvider);
  const rawEnv = buildStandardEnvVars(spec, runCtx, { hasStorageProvider: storageAvailable });
  const env: Record<string, string> = {};
  const maskedSet = new Set<string>();
  for (const [k, v] of Object.entries(rawEnv)) {
    const clean = redactSecretString(v);
    if (clean !== v) maskedSet.add(k);
    env[k] = clean;
  }
  if (rawCtx.hfToken || input.hfToken || extraConfig.hfToken || extraConfig.HF_TOKEN || opts?.hasCoreHfToken) {
    env.HF_TOKEN = REDACTED_PLACEHOLDER;
    maskedSet.add('HF_TOKEN');
  }
  for (const [k, v] of Object.entries(input.extraEnv ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)) continue;
    if (isSensitiveKey(k)) {
      env[k] = REDACTED_PLACEHOLDER;
      maskedSet.add(k);
    } else {
      const str = typeof v === 'string' ? v : JSON.stringify(sanitizeForRemoteSpec(v ?? ''));
      const clean = redactSecretString(str);
      if (clean !== str) maskedSet.add(k);
      env[k] = clean;
    }
  }
  for (const k of Object.keys(extraConfig)) {
    if (isSensitiveKey(k)) {
      const envKey = toEnvKeyName(k);
      if (envKey) { env[envKey] = REDACTED_PLACEHOLDER; maskedSet.add(envKey); }
    }
  }
  return {
    env, shellExports: renderEnvExports(env), maskedKeys: Array.from(maskedSet).sort(),
    gracefulStopFile: resolveGracefulStopFile(runCtx), storageAvailable,
  };
}

export function buildCustomSmokeTestScript(
  spec: TrainJobSpec,
  runCtx: RemoteTrainContext,
  opts?: BuildCustomSmokeOptions,
): string {
  return buildCustomSmokeTestScriptImpl(spec, runCtx, opts);
}

export function buildCustomGracefulStopScript(runCtx: RemoteTrainContext, graceSec = 60): string {
  const waitSec = Number.isFinite(graceSec) && graceSec > 0 ? Math.min(300, Math.round(graceSec)) : 60;
  const qRunDir = shQuote(runCtx.remoteRunDir);
  const qStop = shQuote(resolveGracefulStopFile(runCtx));
  const qPid = shQuote(`${runCtx.remoteRunDir}/train.pid`);
  return [
    '#!/usr/bin/env bash', 'set -euo pipefail', `export STELAXIS_GRACEFUL_STOP_FILE=${qStop}`,
    `cleanup() { rm -f ${qStop} 2>/dev/null || true; }`, 'trap cleanup EXIT', 'P=""',
    `if [ -f ${qPid} ]; then`, `  P=$(cat ${qPid} 2>/dev/null | tr -dc '0-9' || true)`, 'fi',
    'if [ -z "$P" ] || [ "$P" -le 1 ] 2>/dev/null || ! kill -0 "$P" 2>/dev/null; then',
    '  cleanup', '  echo "STELAXIS_GRACEFUL_STOP_STATUS=not_running"', '  exit 2', 'fi',
    `mkdir -p ${qRunDir}`, `printf 'stop\\n' > ${qStop}`, 'waited=0',
    `while [ "$waited" -lt ${waitSec} ] && kill -0 "$P" 2>/dev/null; do`, '  sleep 1', '  waited=$((waited + 1))', 'done',
    'if ! kill -0 "$P" 2>/dev/null; then', '  cleanup', '  echo "STELAXIS_GRACEFUL_STOP_STATUS=exited_gracefully"', '  exit 0', 'fi',
    'kill -TERM -- -"$P" 2>/dev/null || kill -TERM "$P" 2>/dev/null || true',
    'for _j in 1 2 3 4 5; do', '  if ! kill -0 "$P" 2>/dev/null; then break; fi', '  sleep 1', 'done',
    'if kill -0 "$P" 2>/dev/null; then', '  kill -KILL -- -"$P" 2>/dev/null || kill -KILL "$P" 2>/dev/null || true', 'fi',
    'cleanup', 'echo "STELAXIS_GRACEFUL_STOP_STATUS=forced_kill"', 'exit 124',
  ].join('\n');
}
