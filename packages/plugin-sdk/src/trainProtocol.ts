import { z } from 'zod';
import { readNonFiniteTrainingLoss } from './trainingDiagnostics.js';

export const STELAXIS_TELEMETRY_PREFIX = '__STELAXIS_TELEMETRY__';
export const MAX_TRAIN_TELEMETRY_BYTES = 65_536;

// Extra script outputs are data files. Never stage launchers, shell shortcuts, documents, logs or previews as weights.
const unsafeOutput = /^\.(?:exe|com|scr|dll|sys|pif|bat|cmd|msi|msp|msc|msix|appx|lnk|url|reg|cpl|hta|inf|jar|js|jse|mjs|cjs|ts|vbs?|vbe|ws[cfh]|ps1|psm1|psd1|pyw?|sh|bash|zsh|rb|pl|php|html?|xhtml|svg|xml|pdf|zip|rar|7z|tar|gz|json|ya?ml|toml|txt|ini|cfg|log|png|jpe?g|webp|tmp|bak|part|partial)$/iu;
export const ScriptArtifactExtensionsSchema = z.array(z.string().regex(/^\.[a-z][a-z0-9]{0,11}$/u)
  .refine(ext=>!unsafeOutput.test(ext),'附加权重后缀不能是可执行文件、配置、日志或预览图')).max(12)
  .transform(values=>[...new Set(values)]);

const count = z.number().int().safe().nonnegative();
const nonNegative = z.number().finite().nonnegative();
const rate = z.number().finite().positive();
const requestId = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);
const prompt = z.string().refine((value) => !value.includes('\0') && Array.from(value).length <= 4096);
const sampleSeed = count.max(2_147_483_647).nullable();
const sampleSampler = z.enum(['euler', 'flowmatch', 'flowmatch_euler']);
const patchFields = {
  lr: rate.optional(),
  unetLr: rate.optional(),
  textEncoderLr: rate.optional(),
  textEncoder2Lr: rate.optional(),
  loraPlusLrRatio: rate.optional(),
  weightDecay: nonNegative.optional(),
  maxGradNorm: nonNegative.optional(),
  saveEverySteps: count.optional(),
  samplePrompts: z.array(prompt).max(128).optional(),
};
const patchObject = z.object(patchFields).strict();
const hasPatchValue = (patch: z.infer<typeof patchObject>) =>
  Object.keys(patchFields).some((key) => patch[key as keyof typeof patchFields] !== undefined);
export const TrainParameterPatchSchema = patchObject.refine(hasPatchValue, '改参命令缺少参数');
export type TrainParameterPatch = z.infer<typeof TrainParameterPatchSchema>;

export const TrainControlCommandSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('save_now'), requestId }).strict(),
  z.object({ kind: z.literal('pause'), requestId }).strict(),
  z.object({ kind: z.literal('graceful_stop'), requestId }).strict(),
  z.object({ kind: z.literal('patch_params'), requestId, ...patchFields }).strict(),
  z.object({
    kind: z.literal('sample_now'),
    requestId,
    prompt,
    negativePrompt: prompt.optional(),
    seed: sampleSeed.optional(),
    sampler: sampleSampler.optional(),
    steps: count.min(1).max(1000),
    guidanceScale: nonNegative,
    width: count.min(64).max(8192).multipleOf(16),
    height: count.min(64).max(8192).multipleOf(16),
  }).strict(),
]).refine((cmd) => cmd.kind !== 'patch_params' || hasPatchValue(cmd), '改参命令缺少参数');
export type TrainControlCommand = z.infer<typeof TrainControlCommandSchema>;

const plainText = z.string().regex(/^[^\0\r\n]*$/);
const remotePath = plainText.max(1024)
  .refine((p) => p.startsWith('/') && !p.includes('\\') && !p.split('/').includes('..'));
const isAllowedKey = (name: string) => !['__proto__', 'constructor', 'prototype'].includes(name);
const groupName = plainText.min(1).max(128).refine(isAllowedKey);
const sha256 = z.string().regex(/^[\da-f]{64}$/i);
const stateFile = z.object({ size: count.min(1), sha256 }).strict();

/** Structural validation only. The caller must still hash and match the actual files. */
export const TrainStateManifestSchema = z.object({
  schemaVersion: z.literal(3),
  step: count.min(1),
  binding: sha256,
  reason: z.enum(['manual', 'periodic', 'pause', 'graceful_stop', 'completed']),
  files: z.object({ 'state.json': stateFile, 'training.safetensors': stateFile }).strict(),
  checkpoint: z.object({
    name: plainText.max(255).regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.safetensors$/u)
      .refine((value) => value.toLowerCase() !== 'training.safetensors'),
    sha256,
  }).strict(),
}).strict();
export type TrainStateManifest = z.infer<typeof TrainStateManifestSchema>;

export const TrainControlAckSchema = z.object({
  kind: z.enum(['patch_params', 'sample_now', 'save_now', 'pause', 'graceful_stop', 'invalid']).optional(),
  requestId: requestId.optional(),
  status: z.enum(['rejected', 'duplicate', 'unconfirmed', 'unavailable', 'applied', 'superseded', 'too_late']),
}).strict().refine((ack) => (ack.status === 'rejected' || ack.requestId !== undefined)
  && (ack.kind !== 'invalid' || ack.status === 'rejected')
  && (ack.status !== 'applied' || ack.kind !== undefined));
export type TrainControlAck = z.infer<typeof TrainControlAckSchema>;

export const TrainLayerHealthSchema = z.object({
  sampled: z.boolean().optional(),
  status: z.enum(['normal', 'zero_grad', 'grad_explode', 'overfit']),
  maxUpdateRatio: nonNegative,
  minUpdateRatio: nonNegative,
  zeroGradLayers: count,
  explodedLayers: count,
  topLayers: z.array(z.object({
    name: plainText.min(1).max(512),
    gradNorm: nonNegative,
    updateRatio: nonNegative,
  }).strict()).max(12),
}).strict().refine((health) => health.minUpdateRatio <= health.maxUpdateRatio);

export interface LossHistoryPoint {
  validationLoss?: number;
  step: number;
  loss: number;
  ts?: number;
  lr?: number;
  lrMap?: Record<string,number>;
  gradNorm?: number;
  vramUsedGb?: number;
  gpuUtilPct?: number;
  secondsPerStep?: number;
}

export const TrainTelemetryEventV3Schema = z.object({
  step: count.optional(),
  totalSteps: count.min(1).optional(),
  epoch: count.optional(),
  loss: nonNegative.optional(),
  lossIssue: z.enum(['nan', 'inf']).optional(),
  validationLoss: nonNegative.optional(),
  deferred_retention: count.optional(),
  lr: nonNegative.optional(),
  lrMap: z.record(groupName, nonNegative).optional(),
  vramUsedGb: nonNegative.optional(),
  gpuUtilPct: nonNegative.max(100).optional(),
  speedText: plainText.max(128).optional(),
  etaSec: nonNegative.optional(),
  gradNorm: nonNegative.optional(),
  layerHealth: TrainLayerHealthSchema.optional(),
  checkpointPath: remotePath.optional(),
  checkpointSha256: sha256.optional(),
  checkpointBytes: count.min(1).optional(),
  adapterManifestSha256: sha256.optional(),
  saveReason: z.enum(['manual', 'periodic', 'pause', 'graceful_stop', 'completed']).optional(),
  statePath: remotePath.optional(),
  stateManifestSha256: sha256.optional(),
  samplePath: remotePath.optional(),
  paused: z.boolean().optional(),
  resumed: z.boolean().optional(),
  status: z.enum(['completed', 'paused', 'stopped', 'failed']).optional(),
  error: plainText.max(128).optional(),
  alert: z.enum(['NAN_LOSS', 'GRAD_EXPLODE', 'GRAD_ZERO', 'OVERFIT_SIGNAL']).optional(),
  paramPatched: TrainParameterPatchSchema.optional(),
  oomDetected: z.boolean().optional(),
  requestId: requestId.optional(),
  controlAck: TrainControlAckSchema.optional(),
}).strict().refine((event) =>
  Object.values(event).some((value) => value !== undefined) &&
  !(event.loss !== undefined && event.lossIssue !== undefined) &&
  !(event.requestId && event.controlAck?.requestId && event.requestId !== event.controlAck.requestId) &&
  !(event.paused && event.resumed) &&
  !(event.status && event.paused !== undefined && (event.status === 'paused') !== event.paused) &&
  (!(event.checkpointSha256 || event.adapterManifestSha256 || event.saveReason || event.checkpointBytes) || event.checkpointPath !== undefined) &&
  (!event.stateManifestSha256 || event.statePath !== undefined));
export type TrainTelemetryEventV3 = z.infer<typeof TrainTelemetryEventV3Schema>;

/** Only parse dedicated JSONL. Ordinary training logs are handled separately by the engine. */
export function parseStelaxisTelemetryLine(line: string): TrainTelemetryEventV3 | null {
  if (typeof line !== 'string' || line.length > MAX_TRAIN_TELEMETRY_BYTES) return null;
  const row = line.trim();
  if (!row.startsWith(STELAXIS_TELEMETRY_PREFIX)) return null;
  if (new TextEncoder().encode(line).byteLength > MAX_TRAIN_TELEMETRY_BYTES) return null;
  const payload = row.slice(STELAXIS_TELEMETRY_PREFIX.length);
  if (!/^[\t ]/.test(payload) || /[\r\n]/.test(payload)) return null;
  try {
    const json: unknown = JSON.parse(payload, (key, value: unknown) => {
      if (!isAllowedKey(key)) throw new Error('遥测字段无效');
      return value;
    });
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    const event = json as Record<string, unknown>;
    const lossIssue = readNonFiniteTrainingLoss(event.loss);
    if (lossIssue && event.lossIssue === undefined) {
      delete event.loss;
      event.lossIssue = lossIssue;
    }
    const parsed = TrainTelemetryEventV3Schema.safeParse(event);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
