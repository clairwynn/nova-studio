import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildControlCommandScript, controlExecutionOptions } from '../../src/control/controlCommands.js';
import { jobFixture, runBash } from './jobFixture.js';

let job: ReturnType<typeof jobFixture>;
beforeEach(() => { job = jobFixture(); });
afterEach(() => { job.dispose(); });

describe('remote command publisher', () => {
  it('writes one atomically published JSON file, detects duplicate ids and preserves an unconsumed command', () => {
    const { context, outputRoot } = job;
    const action = { kind: 'sample_now' as const, requestId: 'sample-1', width: 512, height: 512,
      prompt: "窗边 '月色' $HOME", steps: 12, guidanceScale: 2 };
    const submit = (change: Partial<typeof action> = {}) =>
      runBash(buildControlCommandScript(context, { ...action, ...change }), outputRoot);
    const pending = path.join(outputRoot, 'control/sample_now.json');
    const initial = submit();
    expect(initial.status, initial.stderr).toBe(0);
    expect(initial.stdout).toContain('queued');
    const { kind: _kind, ...payload } = action;
    expect(JSON.parse(fs.readFileSync(pending, 'utf8'))).toEqual(payload);
    expect(fs.existsSync(path.join(outputRoot, 'control/sample_now.tmp'))).toBe(false);
    const retry = submit();
    expect(retry.status, retry.stderr).toBe(0);
    expect(retry.stdout).toContain('duplicate');
    expect(submit({ prompt: 'changed' }).status).not.toBe(0);
    expect(submit({ requestId: 'sample-2' }).status).not.toBe(0);
    expect(JSON.parse(fs.readFileSync(pending, 'utf8'))).toEqual(payload);
    fs.unlinkSync(pending);
    const afterClaim = submit();
    expect(afterClaim.stdout).toContain('duplicate');
    expect(fs.existsSync(pending)).toBe(false);
  }, 90_000);

  it('marks pause and graceful stop as cancellation-independent and refuses retired runs', () => {
    for (const kind of ['save_now', 'pause', 'graceful_stop'] as const) {
      const command = { kind, requestId: 'test-' + kind };
      expect(controlExecutionOptions(command).ignoreCancel).toBe(kind !== 'save_now');
    }
    fs.writeFileSync(path.join(job.outputRoot, 'train.exit'), '0');
    const result = runBash(job.engine.buildControlCommandScript(job.context, { kind: 'pause', requestId: 'hold' }), job.outputRoot);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('inactive run directory');
    expect(fs.existsSync(path.join(job.outputRoot, 'control/pause.json'))).toBe(false);
  }, 35_000);

  it('rejects a command whose UTF-8 size exceeds the Python inbox limit', () => {
    expect(() => buildControlCommandScript(job.context, {
      kind: 'patch_params', requestId: 'huge', samplePrompts: Array.from({ length: 8 }, () => '图'.repeat(4096)),
    })).toThrow(/64 KiB/);
  });
});
