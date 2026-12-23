import path from 'node:path';
import type { RemoteTrainContext, TrainJobSpec } from '@nova/plugin-sdk';
import { isSensitiveKey, REDACTED_PLACEHOLDER, redactSecretString, sanitizeForRemoteSpec } from './protocol.js';
import type { CustomScriptTemplate } from './templates.js';

export const STANDARD_ENV_VAR_NAMES = Object.freeze([
  'NOVA_RUN_ID',
  'NOVA_JOB_NAME',
  'NOVA_DATASET_DIR',
  'NOVA_OUTPUT_DIR',
  'NOVA_MODELS_DIR',
  'NOVA_TRIGGER_WORD',
  'NOVA_STEPS',
  'NOVA_LR',
  'NOVA_RANK',
  'NOVA_RESOLUTION',
  'NOVA_RESUME_PATH',
  'NOVA_GRACEFUL_STOP_FILE',
] as const);

export interface EnvPreviewRequest {
  spec?: Partial<TrainJobSpec>;
  runCtx?: Partial<RemoteTrainContext>;
  extraEnv?: Record<string, unknown>;
  runId?: string;
  jobName?: string;
  triggerWord?: string;
  steps?: number;
  learningRate?: number;
  loraRank?: number;
  resolution?: number;
  resumeCheckpointPath?: string;
  modelsDir?: string;
  hfToken?: string;
  extraConfig?: Record<string, unknown>;
}

export interface EnvPreviewResult {
  env: Record<string, string>;
  shellExports: string[];
  maskedKeys: string[];
  gracefulStopFile: string;
  storageAvailable: boolean;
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
  const override =
    typeof spec?.extraConfig?.customInstallScript === 'string' && spec.extraConfig.customInstallScript.trim()
      ? spec.extraConfig.customInstallScript.trim()
      : '';
  return `set -euo pipefail\n${override || template?.installScript || defaultScript || 'echo "ready"'}`;
}

export function resolveGracefulStopFile(runCtx: Pick<RemoteTrainContext, 'remoteRunDir'>): string {
  return `${runCtx.remoteRunDir}/.nova_graceful_stop`;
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

export function resolveModelsDir(spec: Pick<TrainJobSpec, 'extraConfig'>, hasStorageProvider: boolean): string {
  const raw =
    typeof spec.extraConfig?.modelsDir === 'string'
      ? spec.extraConfig.modelsDir.trim()
      : typeof spec.extraConfig?.resolvedModelsDir === 'string'
        ? spec.extraConfig.resolvedModelsDir.trim()
        : '';
  if (raw && raw.startsWith('/') && !raw.includes('..') && !raw.includes('\0') && !/[\r\n]/.test(raw)) return raw;
  return hasStorageProvider ? '/content/models' : '';
}

export function buildStandardEnvVars(
  spec: TrainJobSpec,
  runCtx: RemoteTrainContext,
  opts?: { hasStorageProvider?: boolean },
): Record<string, string> {
  return {
    NOVA_RUN_ID: spec.runId || runCtx.runId,
    NOVA_JOB_NAME: spec.jobName,
    NOVA_DATASET_DIR: runCtx.remoteDatasetDir,
    NOVA_OUTPUT_DIR: runCtx.remoteOutputDir,
    NOVA_MODELS_DIR: resolveModelsDir(spec, Boolean(opts?.hasStorageProvider)),
    NOVA_TRIGGER_WORD: spec.triggerWord,
    NOVA_STEPS: String(spec.steps),
    NOVA_LR: String(spec.learningRate),
    NOVA_RANK: String(spec.loraRank),
    NOVA_RESOLUTION: String(spec.resolution),
    NOVA_RESUME_PATH: resolveRemoteResumePath(spec, runCtx),
    NOVA_GRACEFUL_STOP_FILE: resolveGracefulStopFile(runCtx),
    NOVA_RUN_DIR: runCtx.remoteRunDir,
    NOVA_TRIGGER: spec.triggerWord,
    NOVA_BATCH_SIZE: String(spec.batchSize),
    NOVA_GRAD_ACCUM: String(spec.gradAccum),
    NOVA_SAVE_EVERY: String(spec.saveEvery),
  };
}

export function renderEnvExports(env: Record<string, string>): string[] {
  return Object.entries(env).map(([k, v]) => `export ${k}=${shQuote(v)}`);
}

const toEnvKeyName = (rawKey: string): string =>
  rawKey.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/^_+|_+$/g, '');

const toFiniteOr = (value: unknown, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

export function buildRedactedEnvPreview(
  input: EnvPreviewRequest,
  opts?: { hasStorageProvider?: boolean; hasCoreHfToken?: boolean },
): EnvPreviewResult {
  const rawSpec = input.spec ?? {};
  const rawCtx = input.runCtx ?? {};
  const runId = String(rawSpec.runId ?? rawCtx.runId ?? input.runId ?? 'preview-run');
  const remoteRunDir = rawCtx.remoteRunDir || `/content/runs/${runId}`;
  const runCtx: RemoteTrainContext = {
    runId,
    remoteRunDir,
    remoteDatasetDir: rawCtx.remoteDatasetDir || `${remoteRunDir}/dataset`,
    remoteOutputDir: rawCtx.remoteOutputDir || `${remoteRunDir}/output`,
    remoteSecretsPath: rawCtx.remoteSecretsPath || `${remoteRunDir}/secrets.env`,
    hfToken: rawCtx.hfToken,
    driveOutputDir: rawCtx.driveOutputDir,
  };
  const extraConfig: Record<string, unknown> = {
    ...(input.extraConfig ?? {}),
    ...(rawSpec.extraConfig ?? {}),
    ...(input.modelsDir !== undefined ? { modelsDir: input.modelsDir } : {}),
  };
  const spec: TrainJobSpec = {
    runId,
    jobName: String(rawSpec.jobName ?? input.jobName ?? 'custom-job'),
    engineId: 'nova.engine-custom-script',
    recipeId: String(rawSpec.recipeId ?? 'custom-script-default'),
    datasetId: String(rawSpec.datasetId ?? 'preview-dataset'),
    datasetName: String(rawSpec.datasetName ?? 'preview-dataset'),
    datasetRemotePath: runCtx.remoteDatasetDir,
    triggerWord: String(rawSpec.triggerWord ?? input.triggerWord ?? ''),
    steps: toFiniteOr(rawSpec.steps ?? input.steps, 1000),
    learningRate: toFiniteOr(rawSpec.learningRate ?? input.learningRate, 0.0001),
    loraRank: toFiniteOr(rawSpec.loraRank ?? input.loraRank, 16),
    batchSize: toFiniteOr(rawSpec.batchSize, 1),
    gradAccum: toFiniteOr(rawSpec.gradAccum, 1),
    saveEvery: toFiniteOr(rawSpec.saveEvery, 250),
    resolution: toFiniteOr(rawSpec.resolution ?? input.resolution, 1024),
    disableSampling: rawSpec.disableSampling !== false,
    cacheTextEmbeddings: Boolean(rawSpec.cacheTextEmbeddings),
    resumeCheckpointPath: rawSpec.resumeCheckpointPath ?? input.resumeCheckpointPath,
    extraConfig,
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
      if (envKey) {
        env[envKey] = REDACTED_PLACEHOLDER;
        maskedSet.add(envKey);
      }
    }
  }
  return {
    env,
    shellExports: renderEnvExports(env),
    maskedKeys: Array.from(maskedSet).sort(),
    gracefulStopFile: resolveGracefulStopFile(runCtx),
    storageAvailable,
  };
}

export function buildCustomSmokeTestScript(
  spec: TrainJobSpec,
  runCtx: RemoteTrainContext,
  opts?: { hasStorageProvider?: boolean },
): string {
  const envLines = renderEnvExports(buildStandardEnvVars(spec, runCtx, opts)).join('\n');
  return `#!/usr/bin/env bash
set -euo pipefail
${envLines}
test -d "$NOVA_DATASET_DIR"
mkdir -p "$NOVA_OUTPUT_DIR"
test -w "$NOVA_OUTPUT_DIR"
python3 - <<'PY'
import json, os, sys
info = {"python": sys.version.split()[0], "runId": os.environ.get("NOVA_RUN_ID", ""), "cuda": False}
try:
    import torch
    info["cuda"] = bool(torch.cuda.is_available())
except Exception:
    pass
print("[smoke] " + json.dumps(info), flush=True)
print("__NOVA_TELEMETRY__ " + json.dumps({"step": 0, "totalSteps": max(1, int(os.environ.get("NOVA_STEPS", "1")))}), flush=True)
PY`;
}

export function buildCustomGracefulStopScript(runCtx: RemoteTrainContext, graceSec = 60): string {
  const waitSec = Number.isFinite(graceSec) && graceSec > 0 ? Math.min(300, Math.round(graceSec)) : 60;
  const qRunDir = shQuote(runCtx.remoteRunDir);
  const qStop = shQuote(resolveGracefulStopFile(runCtx));
  const qPid = shQuote(`${runCtx.remoteRunDir}/train.pid`);
  return `#!/usr/bin/env bash
set -euo pipefail
export NOVA_GRACEFUL_STOP_FILE=${qStop}
cleanup() { rm -f ${qStop} 2>/dev/null || true; }
trap cleanup EXIT
P=""
if [ -f ${qPid} ]; then
  P=$(cat ${qPid} 2>/dev/null | tr -dc '0-9' || true)
fi
if [ -z "$P" ] || [ "$P" -le 1 ] 2>/dev/null || ! kill -0 "$P" 2>/dev/null; then
  cleanup
  echo "NOVA_GRACEFUL_STOP_STATUS=not_running"
  exit 2
fi
mkdir -p ${qRunDir}
printf 'stop\\n' > ${qStop}
waited=0
while [ "$waited" -lt ${waitSec} ] && kill -0 "$P" 2>/dev/null; do
  sleep 1
  waited=$((waited + 1))
done
if ! kill -0 "$P" 2>/dev/null; then
  cleanup
  echo "NOVA_GRACEFUL_STOP_STATUS=exited_gracefully"
  exit 0
fi
kill -TERM -- -"$P" 2>/dev/null || kill -TERM "$P" 2>/dev/null || true
for _j in 1 2 3 4 5; do
  if ! kill -0 "$P" 2>/dev/null; then break; fi
  sleep 1
done
if kill -0 "$P" 2>/dev/null; then
  kill -KILL -- -"$P" 2>/dev/null || kill -KILL "$P" 2>/dev/null || true
fi
cleanup
echo "NOVA_GRACEFUL_STOP_STATUS=forced_kill"
exit 124`;
}
