import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildControlCommandScript, controlExecutionOptions } from '../../src/control/controlCommands.js';
import { jobFixture, runBash } from './jobFixture.js';

let job: ReturnType<typeof jobFixture>;
beforeEach(() => { job = jobFixture(); });
afterEach(() => { job.dispose(); });

describe('remote command publisher', () => {
  it('writes one atomically published JSON file, detects duplicate ids and preserves an unconsumed command', async () => {
    const { context, outputRoot } = job;
    const action = { kind: 'sample_now' as const, requestId: 'sample-1', width: 512, height: 512,
      prompt: "窗边 '月色' $HOME", steps: 12, guidanceScale: 2 };
    const submit = (change: Partial<typeof action> = {}) =>
      runBash(buildControlCommandScript(context, { ...action, ...change }), outputRoot);
    const pending = path.join(outputRoot, 'control/sample_now.json');
    const initial = await submit();
    expect(initial.status, initial.stderr).toBe(0);
    expect(initial.stdout).toContain('queued');
    const { kind: _kind, ...payload } = action;
    expect(JSON.parse(fs.readFileSync(pending, 'utf8'))).toEqual(payload);
    expect(fs.existsSync(path.join(outputRoot, 'control/sample_now.tmp'))).toBe(false);
    const retry = await submit();
    expect(retry.status, retry.stderr).toBe(0);
    expect(retry.stdout).toContain('duplicate');
    expect((await submit({ prompt: 'changed' })).status).not.toBe(0);
    expect((await submit({ requestId: 'sample-2' })).status).not.toBe(0);
    expect(JSON.parse(fs.readFileSync(pending, 'utf8'))).toEqual(payload);
    fs.unlinkSync(pending);
    const afterClaim = await submit();
    expect(afterClaim.stdout).toContain('duplicate');
    expect(fs.existsSync(pending)).toBe(false);
  }, 90_000);

  it('marks pause and graceful stop as cancellation-independent and refuses retired runs', async () => {
    for (const kind of ['save_now', 'pause', 'graceful_stop'] as const) {
      const command = { kind, requestId: 'test-' + kind };
      expect(controlExecutionOptions(command).ignoreCancel).toBe(kind !== 'save_now');
    }
    fs.writeFileSync(path.join(job.outputRoot, 'train.exit'), '0');
    const result = await runBash(job.engine.buildControlCommandScript(job.context, { kind: 'pause', requestId: 'hold' }), job.outputRoot);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('inactive run directory');
    expect(fs.existsSync(path.join(job.outputRoot, 'control/pause.json'))).toBe(false);
  }, 35_000);

  it('publishes .stelaxis_graceful_stop marker for script mode and leaves engine mode clean', async () => {
    const marker = path.join(job.outputRoot, '.stelaxis_graceful_stop');
    fs.writeFileSync(path.join(job.outputRoot, '_host_config.json'), JSON.stringify({ mode: 'engine' }));
    const engineStop = await runBash(
      buildControlCommandScript(job.context, { kind: 'graceful_stop', requestId: 'eng-stop-1' }), job.outputRoot,
    );
    expect(engineStop.status, engineStop.stderr).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);

    fs.rmSync(path.join(job.outputRoot, 'control'), { recursive: true, force: true });
    fs.writeFileSync(path.join(job.outputRoot, '_host_config.json'), JSON.stringify({ mode: 'script' }));
    const scriptStop = await runBash(
      buildControlCommandScript(job.context, { kind: 'graceful_stop', requestId: 'scr-stop-1' }), job.outputRoot,
    );
    expect(scriptStop.status, scriptStop.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toMatchObject({
      schemaVersion: 1, kind: 'graceful_stop', requestId: 'scr-stop-1',
    });
    const duplicate = await runBash(
      buildControlCommandScript(job.context, { kind: 'graceful_stop', requestId: 'scr-stop-1' }), job.outputRoot,
    );
    expect(duplicate.status, duplicate.stderr).toBe(0);
    expect(duplicate.stdout).toContain('duplicate');
  }, 60_000);

  it('rejects a command whose UTF-8 size exceeds the Python inbox limit', () => {
    expect(() => buildControlCommandScript(job.context, {
      kind: 'patch_params', requestId: 'huge', samplePrompts: Array.from({ length: 8 }, () => '图'.repeat(4096)),
    })).toThrow(/64 KiB/);
  });

  it('accepts optional negativePrompt, seed and sampler on sample_now while rejecting invalid values', () => {
    const base = {
      kind: 'sample_now' as const, requestId: 'sample-ext-1', width: 512, height: 512,
      prompt: 'portrait', steps: 16, guidanceScale: 3.5,
    };
    expect(buildControlCommandScript(job.context, {
      ...base, negativePrompt: 'blurry', seed: 42, sampler: 'flowmatch_euler',
    })).toContain('STELAXIS_CONTROL');
    expect(buildControlCommandScript(job.context, {
      ...base, requestId: 'sample-ext-2', seed: null, negativePrompt: '',
    })).toContain('STELAXIS_CONTROL');
    expect(() => buildControlCommandScript(job.context, {
      ...base, requestId: 'sample-ext-bad', sampler: 'unknown_sampler' as 'euler',
    })).toThrow();
    expect(() => buildControlCommandScript(job.context, {
      ...base, requestId: 'sample-ext-seed', seed: -1,
    })).toThrow();
  });
});
