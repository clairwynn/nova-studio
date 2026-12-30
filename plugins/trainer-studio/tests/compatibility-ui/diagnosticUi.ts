import type { RunRecord, TrainingDiagnostic } from '@stelaxis/plugin-sdk';
import { getRunMetrics, sanitizeDownloadText } from './monitorTypes.js';

const CODES = new Set<string>([
  'CUDA_OOM', 'NAN_LOSS', 'BF16_UNSUPPORTED', 'HF_UNAUTHORIZED', 'DISK_FULL', 'NETWORK_DROP', 'UNKNOWN',
]);
const ACTIONS = new Set<string>(['model_sources', 'storage', 'compute', 'retry_delivery', 'logs']);
const DTYPES = new Set<string>(['bf16', 'fp16', 'fp32']);
const INTEGER_KEYS = new Set<string>(['batchSize', 'resolution', 'loraRank']);
const BOOLEAN_KEYS = new Set<string>(['quantize', 'cacheTextEmbeddings', 'gradientCheckpointing']);
const NAME_KEYS = new Set<string>(['quantizeMode', 'optimizer', 'scheduler']);
const PARAM_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export const hasDeliveryRetry = (run: RunRecord): boolean => {
  const state = getRunMetrics(run).deliveryState;
  return Boolean(state?.retryable && !state.archivedAllRequiredTargets);
};

export const isDiagnosticRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

export function readDiagnosticPatch(value: unknown): Record<string, unknown> | null {
  if (!isDiagnosticRecord(value)) return null;
  const entries = Object.entries(value);
  if (!entries.length) return null;
  for (const [key, item] of entries) {
    const valid = INTEGER_KEYS.has(key) ? typeof item === 'number' && Number.isSafeInteger(item) && item > 0
      : BOOLEAN_KEYS.has(key) ? typeof item === 'boolean'
      : NAME_KEYS.has(key) ? typeof item === 'string' && PARAM_NAME.test(item) && sanitizeDownloadText(item) === item
      : key === 'dtype' ? typeof item === 'string' && DTYPES.has(item)
      : key === 'learningRate' && typeof item === 'number' && Number.isFinite(item) && item > 0;
    if (!valid) return null;
  }
  if (value.quantize === true && (typeof value.quantizeMode !== 'string' || value.quantizeMode === 'none')) return null;
  if (value.quantize === false && value.quantizeMode !== undefined && value.quantizeMode !== 'none') return null;
  const patch = Object.fromEntries(entries);
  if (patch.quantize === false && patch.quantizeMode === undefined) patch.quantizeMode = 'none';
  return patch;
}

function publicText(value: unknown, limit: number, fallback: string): string {
  const text = typeof value === 'string' ? sanitizeDownloadText(value) : '';
  return text && !text.includes('[REDACTED]') && Array.from(text).length <= limit ? text : fallback;
}

export function getTrainingDiagnostic(run: RunRecord): TrainingDiagnostic | null {
  if (hasDeliveryRetry(run) || run.status === 'completed' || run.status === 'stopped') return null;
  const diagnostic = getRunMetrics(run).trainingDiagnostic;
  if (!diagnostic || typeof diagnostic.code !== 'string' || !CODES.has(diagnostic.code)) return null;
  const fallbackAction = diagnostic.code === 'HF_UNAUTHORIZED' ? 'model_sources'
    : diagnostic.code === 'DISK_FULL' ? 'storage' : diagnostic.code === 'NETWORK_DROP' ? 'compute' : 'logs';
  return {
    ...diagnostic,
    title: publicText(diagnostic.title, 12, '训练异常'),
    suggestion: publicText(diagnostic.suggestion, 36, '查看训练日志定位异常'),
    action: diagnostic.action && ACTIONS.has(diagnostic.action) ? diagnostic.action : fallbackAction,
  };
}

