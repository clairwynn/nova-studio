import { createHash } from 'node:crypto';
import {
  GridSweepRequestSchema,
  MAX_GRID_COMBINATIONS,
  MAX_GRID_LR_ITEMS,
  MAX_GRID_RANK_ITEMS,
  MAX_GRID_STEPS_ITEMS,
  type GridExpandedItem,
  type GridPreviewResult,
  type GridSweepRequest,
} from './types.js';

import {configFor,guardQueueData} from './queuePolicy.js';
import {cartesian,experiment} from './experiment.js';

export class GridValidationError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'GridValidationError';
  }
}

const DEFAULT_LEARNING_RATE = 1e-4;
const DEFAULT_LORA_RANK = 16;
const DEFAULT_STEPS = 1000;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function formatZodError(issues: ReadonlyArray<{ path: (string | number)[]; message: string }>): string {
  const first = issues[0];
  if (!first) return '网格实验请求格式无效';
  const loc = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
  return `网格参数无效（${loc}${first.message}）`;
}

function readPositiveFinite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function readPositiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

function readNonNegativeFinite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function sanitizeSlug(raw: string, maxLen: number): string {
  const cleaned = raw
    .trim()
    .replace(/[\s/\\:*?"<>|]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return (cleaned || 'grid').slice(0, maxLen);
}

function formatLrCompact(lr: number): string {
  if (lr < 0.01 || lr >= 1000) {
    return lr.toExponential().replace(/\.?0+e/, 'e').replace('e+', 'e');
  }
  return String(Number(lr.toPrecision(4)));
}

function cloneSafeRecord(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(record)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    out[key] = val;
  }
  return out;
}

function canonicalizeForHash(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeForHash(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([k]) => !FORBIDDEN_KEYS.has(k))
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeForHash(v)}`).join(',')}}`;
}

function resolveAxes(parsed: GridSweepRequest): {
  learningRates: number[];
  loraRanks: number[];
  stepsList: number[];
} {
  const learningRates = parsed.axes.learningRates
    ? [...parsed.axes.learningRates]
    : [readPositiveFinite(parsed.baseJobSpec.learningRate, DEFAULT_LEARNING_RATE)];
  const loraRanks = parsed.axes.loraRanks
    ? [...parsed.axes.loraRanks]
    : [readPositiveInt(parsed.baseJobSpec.loraRank, DEFAULT_LORA_RANK)];
  const stepsList = parsed.axes.stepsList
    ? [...parsed.axes.stepsList]
    : [readPositiveInt(parsed.baseJobSpec.steps, DEFAULT_STEPS)];

  if (learningRates.length > MAX_GRID_LR_ITEMS) {
    throw new GridValidationError(`learningRates 最多允许 ${MAX_GRID_LR_ITEMS} 项`);
  }
  if (loraRanks.length > MAX_GRID_RANK_ITEMS) {
    throw new GridValidationError(`loraRanks 最多允许 ${MAX_GRID_RANK_ITEMS} 项`);
  }
  if (stepsList.length > MAX_GRID_STEPS_ITEMS) {
    throw new GridValidationError(`stepsList 最多允许 ${MAX_GRID_STEPS_ITEMS} 项`);
  }
  return { learningRates, loraRanks, stepsList };
}

function computeDeterministicBatchId(batchName: string, spec: GridSweepRequest): string {
  const hash = createHash('sha256')
    .update(
      canonicalizeForHash({
        batchName,
        axes: spec.axes,
        baseJobSpec: spec.baseJobSpec,
        maxCombinations: spec.maxCombinations,
      }),
    )
    .digest('hex');
  return `grid-${hash.slice(0, 8)}`;
}

export function validateGridSweepRequest(input: unknown): GridSweepRequest {
  const result = GridSweepRequestSchema.safeParse(input);
  if (!result.success) {
    throw new GridValidationError(formatZodError(result.error.issues));
  }
  const parsed = result.data;
  parsed.baseJobSpec=cloneSafeRecord(parsed.baseJobSpec);
  guardQueueData(parsed);
  if(parsed.axes.dimensions||configFor(parsed.baseJobSpec).mode){cartesian(parsed);return parsed;}
  if (parsed.maxCombinations > MAX_GRID_COMBINATIONS) {
    throw new GridValidationError(
      `网格实验组合数硬上限为 ${MAX_GRID_COMBINATIONS}，拒绝 maxCombinations=${parsed.maxCombinations}`,
    );
  }
  const { learningRates, loraRanks, stepsList } = resolveAxes(parsed);
  const totalCombinations = learningRates.length * loraRanks.length * stepsList.length;
  const effectiveMax = Math.min(parsed.maxCombinations, MAX_GRID_COMBINATIONS);
  if (totalCombinations > effectiveMax) {
    throw new GridValidationError(
      `网格总组合数 ${totalCombinations} 超过允许上限 ${effectiveMax}（硬上限 ${MAX_GRID_COMBINATIONS}）`,
    );
  }
  return parsed;
}

export interface ExpandGridOptions {
  maxTotalCuBudget?: number | null;
  batchId?: string;
}

export function expandGridSweep(input: unknown, opts: ExpandGridOptions = {}): GridPreviewResult {
  const parsed = validateGridSweepRequest(input);
  const { learningRates, loraRanks, stepsList } = resolveAxes(parsed);
  const baseTitleRaw = typeof parsed.baseJobSpec.title === 'string' ? parsed.baseJobSpec.title : 'sweep';
  const batchName = parsed.batchName ?? (baseTitleRaw.trim() || 'grid-sweep');
  const batchId = opts.batchId && opts.batchId.trim()
    ? sanitizeSlug(opts.batchId, 48)
    : computeDeterministicBatchId(batchName, parsed);
  if(parsed.axes.dimensions||configFor(parsed.baseJobSpec).mode)return experiment(parsed,batchName,batchId,opts.maxTotalCuBudget);
  const batchTag = batchId.slice(-6);
  const effectiveMaxCombinations = Math.min(parsed.maxCombinations, MAX_GRID_COMBINATIONS);
  const perJobCu = parsed.estimatedCuPerJob !== undefined
    ? parsed.estimatedCuPerJob
    : readNonNegativeFinite(parsed.baseJobSpec.estimatedCu, 0);

  const items: GridExpandedItem[] = [];
  let index = 0;
  for (const learningRate of learningRates) {
    for (const loraRank of loraRanks) {
      for (const steps of stepsList) {
        const orderLabel = String(index + 1).padStart(2, '0');
        const lrText = formatLrCompact(learningRate);
        const title = `${batchName} [${batchTag}] #${orderLabel} (lr=${lrText}, r=${loraRank}, s=${steps})`;
        const payload = cloneSafeRecord(parsed.baseJobSpec);
        payload.learningRate = learningRate;
        payload.loraRank = loraRank;
        payload.steps = steps;
        payload.gridBatchId = batchId;
        payload.gridIndex = index;
        payload.gridTitle = title;
        items.push({
          index,
          title,
          learningRate,
          loraRank,
          steps,
          payload,
          estimatedCu: perJobCu,
        });
        index += 1;
      }
    }
  }

  const estimatedTotalCu = Number((items.length * perJobCu).toFixed(4));
  const rawBudget = Math.min(parsed.maxTotalCuBudget??Infinity,opts.maxTotalCuBudget??Infinity);
  const maxTotalCuBudget = typeof rawBudget === 'number' && Number.isFinite(rawBudget) && rawBudget >= 0
    ? rawBudget
    : null;
  const exceedsCuBudget = maxTotalCuBudget !== null && estimatedTotalCu > maxTotalCuBudget;

  return {
    batchId,
    batchName,
    totalCombinations: items.length,
    effectiveMaxCombinations,
    estimatedTotalCu,
    exceedsCuBudget,
    maxTotalCuBudget,
    items,
  };
}
