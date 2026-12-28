import { z } from 'zod';
import type { ComputeSession } from './compute.js';
import type { ModelProfile } from './modelProfile.js';

const TrainingDiagnosticCodeSchema = z.enum([
  'CUDA_OOM', 'NAN_LOSS', 'BF16_UNSUPPORTED', 'HF_UNAUTHORIZED', 'DISK_FULL', 'NETWORK_DROP', 'UNKNOWN',
]);
export type TrainingDiagnosticCode = z.infer<typeof TrainingDiagnosticCodeSchema>;

export function isTrainingDiagnosticCode(value: unknown): value is TrainingDiagnosticCode {
  return TrainingDiagnosticCodeSchema.safeParse(value).success;
}

const optionToken = z.string().regex(/^[a-z0-9_.-]{1,32}$/i);
export const TrainingDiagnosticPatchSchema = z.object({
  dtype: z.enum(['fp16', 'bf16', 'fp32']).optional(),
  quantize: z.boolean().optional(),
  quantizeMode: optionToken.optional(),
  cacheTextEmbeddings: z.boolean().optional(),
  gradientCheckpointing: z.boolean().optional(),
  batchSize: z.number().int().positive().safe().optional(),
  resolution: z.number().int().positive().safe().optional(),
  loraRank: z.number().int().positive().safe().optional(),
  learningRate: z.number().finite().positive().optional(),
  optimizer: optionToken.optional(),
  scheduler: optionToken.optional(),
}).strict().refine((patch) => Object.values(patch).some((value) => value !== undefined));

export const TrainingDiagnosticV3Schema = z.object({
  code: z.union([TrainingDiagnosticCodeSchema, z.enum(['GRAD_EXPLODE', 'GRAD_ZERO', 'OVERFIT_SIGNAL'])]),
  title: z.string().trim().min(1).max(80),
  fact: z.string().trim().min(1).max(1024),
}).strict();
export type TrainingDiagnosticV3 = z.infer<typeof TrainingDiagnosticV3Schema>;

/** @deprecated Read previous diagnostics only. New producers use TrainingDiagnosticV3Schema. */
export const TrainingDiagnosticSchema = z.object({
  code: TrainingDiagnosticCodeSchema,
  title: z.string().trim().min(1).max(12),
  suggestion: z.string().trim().min(1).max(36),
  autoFixPatch: TrainingDiagnosticPatchSchema.optional(),
  action: z.enum(['model_sources', 'storage', 'compute', 'retry_delivery', 'logs']).optional(),
  signal: z.enum(['nonfinite_loss', 'gradient_explosion', 'loss_oscillation', 'overfitting', 'vram_fragmentation']).optional(),
}).strict();

export type TrainingDiagnosticPatch = z.infer<typeof TrainingDiagnosticPatchSchema>;
/** @deprecated Retained for the v2 workload until its telemetry producer is retired. */
export type TrainingDiagnostic = z.infer<typeof TrainingDiagnosticSchema>;
export type NonFiniteTrainingLoss = 'nan' | 'inf';

export interface TrainingLossAnomaly {
  code: 'NAN_LOSS';
  firstStep: number;
  lastStep: number;
  recoveredAtStep?: number;
}

export interface TrainingLossState {
  step: number;
  kind: 'finite' | NonFiniteTrainingLoss;
  consecutiveNonFinite: number;
  lastAnomaly?: TrainingLossAnomaly;
}

export interface TrainingLossPoint {
  step: number;
  loss: number;
  validationLoss?: number;
}

export interface TrainingDiagnosticInput {
  recentLogs?: readonly string[];
  lossHistory?: readonly TrainingLossPoint[];
  config?: Readonly<Record<string, unknown>>;
  profile?: ModelProfile | null;
  session?: Pick<ComputeSession, 'hardware' | 'gpuName' | 'vramMib'> | null;
  consecutiveNonFiniteLoss?: number;
  oomDetected?: boolean;
  terminal?: boolean;
  failureMessage?: string;
  deliveryFailed?: boolean;
  isPatchSupported?: (patch: TrainingDiagnosticPatch) => boolean;
}

export function readNonFiniteTrainingLoss(value: unknown): NonFiniteTrainingLoss | undefined {
  if (typeof value === 'number' && !Number.isFinite(value)) return Number.isNaN(value) ? 'nan' : 'inf';
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return /^[+-]?nan$/i.test(text) ? 'nan' : /^[+-]?inf(?:inity)?$/i.test(text) ? 'inf' : undefined;
}
