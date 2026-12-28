import { describe, expect, it } from 'vitest';
import {
  STELAXIS_TELEMETRY_PREFIX, TrainControlAckSchema, TrainStateManifestSchema, parseStelaxisTelemetryLine,
} from '../src/index.js';

const read = (value: unknown) => parseStelaxisTelemetryLine(STELAXIS_TELEMETRY_PREFIX + ' ' + JSON.stringify(value));
const digest = 'a'.repeat(64);
const state = { size: 15, sha256: digest };
const tensors = { size: 35, sha256: 'b'.repeat(64) };
const files = { 'state.json': state, 'training.safetensors': tensors };
const checkpoint = { name: '样本_step10_0123456789abcd.safetensors', sha256: digest };
const manifest = { schemaVersion: 3, step: 10, binding: digest, reason: 'pause', files, checkpoint };

describe('checkpoint and control receipts', () => {
  it('validates the structural manifest without trusting extra files or renamed state', () => {
    expect(TrainStateManifestSchema.parse(manifest)).toEqual(manifest);
    for (const invalid of [
      { step: 0 }, { schemaVersion: 2 }, { binding: 'unverified' }, { reason: 'manual_save' },
      { checkpoint: { ...checkpoint, name: '../weights.safetensors' } },
      { checkpoint: { ...checkpoint, name: 'training.safetensors' } },
      { files: { 'state.json': state } }, { files: { ...files, extra: state } },
      { files: { ...files, 'state.json': { ...state, size: 0 } } },
    ]) expect(TrainStateManifestSchema.safeParse({ ...manifest, ...invalid }).success).toBe(false);
  });

  it('retains pause, resume, health and failure information but refuses conflicting receipts', () => {
    const pause = {
      step: 10, totalSteps: 20, status: 'paused', paused: true,
      checkpointPath: '/output/' + checkpoint.name, checkpointSha256: checkpoint.sha256,
      statePath: '/output/state/state_step_10', stateManifestSha256: digest,
    };
    expect(read(pause)).toEqual(pause);
    for (const event of [
      { step: 10, resumed: true }, { step: 20, alert: 'OVERFIT_SIGNAL' },
      { status: 'failed', error: 'FloatingPointError' },
    ]) expect(read(event)).toEqual(event);
    for (const invalid of [
      { statePath: '/output/../state' }, { checkpointSha256: 'no' }, { stateManifestSha256: 'x'.repeat(64) },
      { status: 'completed' }, { resumed: true }, { error: 'bad\nline' }, { alert: 'UNKNOWN' },
    ]) expect(read({ ...pause, ...invalid })).toBeNull();
  });

  it('matches the request id and accepts recovered journal entries without a kind', () => {
    const applied = { requestId: 'save-1', kind: 'save_now', status: 'applied' };
    for (const ack of [
      applied, { status: 'rejected', kind: 'invalid' },
      { status: 'unconfirmed', requestId: 'lost' }, { status: 'duplicate', requestId: 'old' },
    ]) expect(read({ controlAck: ack })).toEqual({ controlAck: ack });
    expect(read({ requestId: 'save-2', controlAck: applied })).toBeNull();
    expect(read({ requestId: 'save-1', controlAck: applied })).toEqual({ requestId: 'save-1', controlAck: applied });
    for (const bad of [
      { status: 'applied' }, { ...applied, requestId: ' save-1 ' },
      { ...applied, status: 'ok' }, { ...applied, kind: 'invalid' },
    ]) expect(TrainControlAckSchema.safeParse(bad).success).toBe(false);
  });
});
