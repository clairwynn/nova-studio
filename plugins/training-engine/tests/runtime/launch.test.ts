import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseTelemetryLine } from '../../src/telemetry/parser.js';
import { jobFixture, runBash } from './jobFixture.js';

let job: ReturnType<typeof jobFixture>;
beforeEach(() => { job = jobFixture(); });
afterEach(() => { job.dispose(); });
const config = {
  mode: 'script', datasets: [{ id: 'source' }], steps: 1,
  scriptMode: { launchCommand: 'python -I -B fixture.py', configFile: { filename: 'test.toml', format: 'toml', content: 'steps=1' } },
};
const program = String.raw`from pathlib import Path
import json, os
assert os.environ["STELAXIS_STEPS"] == "1"
assert Path("user_config.toml").read_text() == "steps=1"
print('__STELAXIS_TELEMETRY__ {"step":1,"loss":0.2,"status":"completed"}')
print('__STELAXIS_TELEMETRY__ {"step":1,"samplePath":"/output/samples/one.png"}')
root = Path("output")
header = json.dumps({"demo.weight":{"dtype":"F32","shape":[1],"data_offsets":[0,4]}}).encode()
(root / "final.safetensors").write_bytes(len(header).to_bytes(8,"little") + header + bytes([1,0,0,0]))
`;

function prepare(input: unknown, programText: string) {
  const { engine, context, outputRoot: cwd } = job;
  const spec = job.approve(input);
  fs.writeFileSync(path.join(cwd, 'fixture.py'), programText);
  job.write(engine.buildJobFiles(spec, context));
  const install = runBash(engine.buildInstallScript(context, spec), cwd);
  expect(install.status, install.stderr + install.stdout).toBe(0);
  return () => {
    const result = runBash(engine.buildLaunchScript(spec, context), cwd);
    expect(fs.readFileSync(path.join(cwd, 'train.exit'), 'utf8').trim()).toBe(String(result.status));
    return result;
  };
}

describe('generated launch script on isolated local Bash with a synthetic process', () => {
  it('runs six hook stages, preserves non-secret receipts and verifies the newly written tensor', () => {
    const stages = ['pre_install', 'pre_train', 'on_step', 'on_save', 'on_sample', 'post_train'];
    const hooks = stages.map((stage) => ({
      stage, language: 'python', everyNSteps: 1, onError: 'abort',
      script: [
        'import json, os',
        'from pathlib import Path',
        'assert "HF_TOKEN" not in os.environ',
        'event = json.loads(Path(os.environ["STELAXIS_HOOK_EVENT_FILE"]).read_text())',
        'with Path("stages.txt").open("a", encoding="utf-8") as f: print(event["stage"], file=f)',
      ].join('\n'),
    }));
    const result = prepare({ ...config, hooks }, program)();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const lines = result.stdout.split(/\r?\n/).map(parseTelemetryLine).filter(Boolean);
    expect(lines).toContainEqual({ step: 1, loss: 0.2 });
    expect(lines.at(-1)).toMatchObject({ step: 1, checkpointPath: '/output/final.safetensors', checkpointSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(lines.every((event) => event?.status !== 'completed')).toBe(true);
    const observed = fs.readFileSync(path.join(job.outputRoot, 'stages.txt'), 'utf8').trim().split(/\r?\n/);
    expect(observed).toEqual(['pre_install', 'pre_train', 'on_step', 'on_sample', 'on_save', 'post_train']);
  }, 80_000);

  it('discovers same-size overwrites in training folders and ignores touched copies and optimizer state', () => {
    const script = program.replace('final.safetensors', 'training/training_lora.safetensors');
    const run = prepare(config, script + [
      'weight = root / "training/training_lora.safetensors"',
      '(root / "old.safetensors").touch()',
      '(root / "optimizer_state.safetensors").write_bytes(weight.read_bytes())',
      '(root / "training.safetensors").write_bytes(weight.read_bytes())',
    ].join('\n'));
    const folder = path.join(job.outputRoot, 'output', 'training');
    fs.mkdirSync(folder);
    // Same JSON layout and tensor length as the file produced by the Python fixture.
    const head = Buffer.from('{"demo.weight": {"dtype": "F32", "shape": [1], "data_offsets": [0, 4]}}');
    const prior = Buffer.concat([Buffer.alloc(8), head, Buffer.alloc(4)]);
    prior.writeBigUInt64LE(BigInt(head.length));
    fs.writeFileSync(path.join(folder, 'training_lora.safetensors'), prior);
    fs.writeFileSync(path.join(folder, '..', 'old.safetensors'), prior);
    const result = run();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const events = result.stdout.split(/\r?\n/).map(parseTelemetryLine).filter(e => e?.checkpointPath);
    expect(events.map(e => e?.checkpointPath)).toEqual(['/output/training/training_lora.safetensors']);
    expect(fs.statSync(path.join(folder, 'training_lora.safetensors')).size).toBe(prior.length);
    expect(result.stderr).toContain('optimizer_state.safetensors');
  }, 65_000);

  it('refuses stale files, optimizer state and invalid weights even if the program exits successfully', () => {
    const run = prepare(config, [
      'from pathlib import Path', 'out = Path("output")',
      '(out / "optimizer.pt").write_bytes(b"state")',
      '(out / "empty.safetensors").write_bytes(b"")',
      '(out / "bad.safetensors").write_bytes(b"invalid")',
      '(out / "state").mkdir()', '(out / "state" / "weights.ckpt").write_bytes(b"x")',
    ].join('\n'));
    fs.writeFileSync(path.join(job.outputRoot, 'output', 'previous.pt'), 'old');
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('"status": "failed"');
    expect(result.stdout).not.toContain('checkpointPath');
    expect(fs.readFileSync(path.join(job.outputRoot, 'output', 'previous.pt'), 'utf8')).toBe('old');
  }, 65_000);

  it('keeps the debug template outside the output tree and returns no production success', () => {
    const run = prepare({ ...config, scriptMode: { ...config.scriptMode, templateId: 'python-debug-sim' } }, program);
    const result = run();
    expect(result.status, result.stderr + result.stdout).toBe(86);
    expect(fs.readdirSync(path.join(job.outputRoot, 'output'))).toEqual([]);
    expect(fs.existsSync(path.join(job.outputRoot, '.stelaxis-debug-sim', 'environment.json'))).toBe(true);
  }, 65_000);

  it('prevents a changed upload from running after validation', () => {
    const run = prepare(config, program);
    fs.appendFileSync(path.join(job.outputRoot, '_host_config.json'), ' ');
    const result = run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('missing job file');
    expect(fs.readdirSync(path.join(job.outputRoot, 'output'))).toEqual([]);
  }, 65_000);
});
