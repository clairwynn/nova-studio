import { describe, expect, it } from 'vitest';
import {
  MAX_TRAIN_TELEMETRY_BYTES, STELAXIS_TELEMETRY_PREFIX, TrainControlCommandSchema,
  TrainingDiagnosticV3Schema, parseStelaxisTelemetryLine,
  type TrainControlCommand, type TrainTelemetryEvent, type TrainTelemetryEventV3,
} from '../src/index.js';

const prefix = STELAXIS_TELEMETRY_PREFIX + ' ';
const parsePayload = (data: unknown) => parseStelaxisTelemetryLine(prefix + JSON.stringify(data));

describe('v3 control files', () => {
  const requestId = 'local-job-01';
  const valid: TrainControlCommand[] = [
    { requestId, kind: 'save_now' },
    { requestId, kind: 'pause' },
    { requestId, kind: 'graceful_stop' },
    { requestId, kind: 'sample_now', prompt: '月色', steps: 20, guidanceScale: 4, width: 1024, height: 1024 },
    { requestId, kind: 'patch_params', lr: 0.01, unetLr: 0.02, textEncoderLr: 0.005, saveEverySteps: 0, samplePrompts: [] },
  ];
  it('requires an id for all five command kinds and disallows out-of-band fields', () => {
    for (const command of valid) {
      expect(TrainControlCommandSchema.parse(command)).toEqual(command);
      expect(TrainControlCommandSchema.safeParse({ ...command, requestId: '' }).success).toBe(false);
      expect(TrainControlCommandSchema.safeParse({ ...command, start: true }).success).toBe(false);
    }
  });
  it('validates the live patch whitelist and sample dimensions', () => {
    for (const patch of [{}, { lr: 0 }, { lr: 1, optimizer: 'adam' }, { saveEverySteps: -1 }, { samplePrompts: [2] }]) {
      expect(TrainControlCommandSchema.safeParse({ requestId, kind: 'patch_params', ...patch }).success).toBe(false);
    }
    for (const width of [63, 65, 8193, 16384]) {
      expect(TrainControlCommandSchema.safeParse({ ...valid[3], width }).success).toBe(false);
    }
    expect(TrainControlCommandSchema.safeParse({ ...valid[3], width:8192, height:64 }).success).toBe(true);
    expect(TrainControlCommandSchema.safeParse({ requestId,kind:'patch_params', textEncoder2Lr:0.01,
      loraPlusLrRatio:2, maxGradNorm:0, weightDecay:0 }).success).toBe(true);
  });
});

describe('v3 training telemetry', () => {
  const layer = { name: 'blocks.12.attn', gradNorm: 0.09, updateRatio: 0.0042 };
  const layerHealth = {
    status: 'normal', maxUpdateRatio: 0.0042, minUpdateRatio: 0.00008,
    zeroGradLayers: 0, explodedLayers: 0, topLayers: [layer],
  } as const;
  it('retains component rates, layer data and control receipts', () => {
    const event: TrainTelemetryEventV3 = {
      step: 250, totalSteps: 2000, epoch: 2, loss: 0.0412, lr: 0.0001, lrMap: { main: 0.0001, te1: 0.00002 },
      vramUsedGb: 18.4, gpuUtilPct: 96, speedText: '3.2s/it', etaSec: 5600, gradNorm: 0.48,
      layerHealth: { ...layerHealth, topLayers: [layer] },
      checkpointPath: '/content/runs/r1/output/job_step250.safetensors',
      samplePath: '/content/runs/r1/output/samples/step_250_0.png',
      paused: false, paramPatched: { lr: 0.00008 }, oomDetected: false,
    };
    const legacy: TrainTelemetryEvent | null = parsePayload(event);
    expect(legacy).toEqual(event);
    expect(parsePayload({ step: 3, loss: 'NaN' })).toEqual({ step: 3, lossIssue: 'nan' });
    expect(parsePayload({ step: 4, loss: '-Infinity' })).toEqual({ step: 4, lossIssue: 'inf' });
    expect(parsePayload({ step: 5, requestId: 'hi', paused: true })).toEqual({ step: 5, requestId: 'hi', paused: true });
  });
  it('enforces the byte limit, a single JSON line and nested safe keys', () => {
    const line = prefix + '{"step":1}';
    expect(parseStelaxisTelemetryLine(line.padEnd(MAX_TRAIN_TELEMETRY_BYTES))).toEqual({ step: 1 });
    for (const malformed of [
      line.padEnd(MAX_TRAIN_TELEMETRY_BYTES + 1), prefix + JSON.stringify({ paramPatched: { samplePrompts: ['星'.repeat(22000)] } }),
      'log: ' + line, prefix + '{\n"step":4}', prefix + '{bad',
      prefix + '{"lrMap":{"__proto__":2}}', prefix + '{"lrMap":{"constructor":2}}',
      prefix + '{"lrMap":{"\\u0070rototype":2}}', prefix + '{"__proto__":{},"step":3}',
    ]) expect(parseStelaxisTelemetryLine(malformed)).toBeNull();
  });
  it('never publishes invalid readings or unknown patch keys', () => {
    for (const input of [
      {}, [], { step: -1 }, { loss: 4, lossIssue: 'nan' }, { gpuUtilPct: 101 }, { lrMap: { te: -1 } },
      { checkpointPath: '/base/../tmp' }, { paramPatched: { lr: 0.0001, mode: 'unsafe' } },
      { layerHealth: { ...layerHealth, topLayers: Array.from({ length: 13 }, () => layer) } },
    ]) expect(parsePayload(input)).toBeNull();
  });
  it('restricts diagnostics to a code, title and fact', () => {
    const diagnostic = { code: 'GRAD_ZERO', title: '零梯度', fact: '连续 50 步更新比低于 1e-7' };
    expect(TrainingDiagnosticV3Schema.parse(diagnostic)).toEqual(diagnostic);
    for (const extra of [{ suggestion: 'abc' }, { autoFixPatch: { lr: 1 } }, { fact: ' ' }]) {
      expect(TrainingDiagnosticV3Schema.safeParse({ ...diagnostic, ...extra }).success).toBe(false);
    }
  });
});
