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
assert Path("test.toml").read_text() == "steps=1"
assert Path(os.environ["STELAXIS_CONFIG_FILE"]).name == "test.toml"
assert Path(os.environ["STELAXIS_MODELS_DIR"]).is_dir()
assert os.environ["STELAXIS_BATCH_SIZE"] == "1"
print('__STELAXIS_TELEMETRY__ {"step":1,"loss":0.2,"status":"completed"}')
sample = Path("output/samples/one.png")
sample.parent.mkdir(exist_ok=True)
sample.write_bytes(b"fixture")
print('__STELAXIS_TELEMETRY__ {"step":1,"samplePath":"/output/samples/one.png"}')
root = Path("output")
header = json.dumps({"demo.weight":{"dtype":"F32","shape":[1],"data_offsets":[0,4]}}).encode()
(root / "final.safetensors").write_bytes(len(header).to_bytes(8,"little") + header + bytes([1,0,0,0]))
`;

async function prepare(input: unknown, programText: string) {
  const { engine, context, outputRoot: cwd } = job;
  const spec = job.approve(input);
  fs.writeFileSync(path.join(cwd, 'fixture.py'), programText);
  job.write(engine.buildJobFiles(spec, context));
  const install = await runBash(engine.buildInstallScript(context, spec), cwd);
  expect(install.status, install.stderr + install.stdout).toBe(0);
  return async () => {
    const result = await runBash(engine.buildLaunchScript(spec, context), cwd);
    expect(fs.readFileSync(path.join(cwd, 'train.exit'), 'utf8').trim()).toBe(String(result.status));
    return result;
  };
}

describe('generated launch script on isolated local Bash with a synthetic process', () => {
  it('runs six hook stages, preserves non-secret receipts and verifies the newly written tensor', async () => {
    const stages = ['pre_install', 'pre_train', 'on_step', 'on_save', 'on_sample', 'post_train'];
    const hooks = stages.map((stage) => ({
      stage, language: 'python', everyNSteps: 1, onError: 'abort',
      script: [
        'import json, os, time',
        'from pathlib import Path',
        'assert "HF_TOKEN" not in os.environ',
        'event = json.loads(Path(os.environ["STELAXIS_HOOK_EVENT_FILE"]).read_text())',
        'stage = event["stage"]',
        'if stage == "on_step":',
        '    assert event["step"] == 1 and event["loss"] == 0.2',
        '    deadline = time.monotonic() + 15',
        '    while not Path("observed-on_sample").exists():',
        '        if time.monotonic() > deadline: raise RuntimeError("blocked the worker output pipe")',
        '        time.sleep(0.01)',
        // Concurrent append loses lines on Windows. Exclusive files record both order and uniqueness.
        'for slot in range(6):',
        '    try: entry = Path("stage-" + str(slot) + ".txt").open("x", encoding="utf-8")',
        '    except FileExistsError: continue',
        '    with entry: print(stage, file=entry)',
        '    break',
        'else: raise RuntimeError("extra hook")',
        'Path("observed-" + stage).touch(exist_ok=False)',
      ].join('\n'),
    }));
    const run = await prepare({ ...config, hooks }, program);
    const result = await run();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const lines = result.stdout.split(/\r?\n/).map(parseTelemetryLine).filter(Boolean);
    expect(lines).toContainEqual({ step: 1, loss: 0.2 });
    expect(lines.at(-1)).toMatchObject({ step: 1, checkpointPath: '/output/final.safetensors', checkpointSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(lines.every((event) => event?.status !== 'completed')).toBe(true);
    const observed = stages.map((stage, index) => {
      expect(fs.existsSync(path.join(job.outputRoot, 'observed-' + stage))).toBe(true);
      if (stage !== 'pre_install') expect(result.stdout).toContain('[hook] ' + stage + ' ' + index + ' exit=0');
      return fs.readFileSync(path.join(job.outputRoot, 'stage-' + index + '.txt'), 'utf8').trim();
    });
    expect(observed.indexOf('on_step')).toBeGreaterThan(observed.indexOf('on_sample'));
    expect(observed.slice(0,2)).toEqual(['pre_install', 'pre_train']);
    expect(observed.slice(2,-1).sort()).toEqual(['on_sample','on_save','on_step']);
    expect(observed.at(-1)).toBe('post_train');
  }, 90_000);

  it('coalesces skipped step buckets and handles continued output after a clipped line', async () => {
    const hook = {stage:'on_step', language:'python', everyNSteps:15, onError:'abort', timeoutSec:8,
      script:[
        'import os, time', 'from pathlib import Path',
        'while not Path("advanced").exists(): time.sleep(0.02)',
        'Path("step.json").write_text(Path(os.environ["STELAXIS_HOOK_EVENT_FILE"]).read_text())',
      ].join('\n')};
    const input = {...config, steps:20, hooks:[hook], scriptMode:{...config.scriptMode,
      stepRegex:'step (\\d+)/(\\d+)', lossRegex:'loss=([0-9.]+)'}};
    const source = program.replace('== "1"', '== "20"').replace(
      "print('__STELAXIS_TELEMETRY__ {\"step\":1,\"loss\":0.2,\"status\":\"completed\"}')",
      "print('step 10/20 loss=0.3 token=512 max_token=1024', flush=True)\nprint('step 20/20 loss=0.2 lr=0.001 eta_sec=45', flush=True)\n" +
      "print('x' * 131072, flush=True)\nPath('advanced').touch()");
    const run = await prepare(input, source);
    const result = await run();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain('[line truncated]');
    expect(result.stdout).toContain('token=512');
    expect(result.stdout).toContain('max_token=1024');
    expect(JSON.parse(fs.readFileSync(path.join(job.outputRoot,'step.json'),'utf8'))).toMatchObject({
      stage:'on_step',step:20,loss:0.2,lr:0.001,
    });
  }, 90_000);

  it('discovers same-size overwrites in training folders and ignores touched copies and optimizer state', async () => {
    const script = program.replace('final.safetensors', 'training/training_lora.safetensors');
    const run = await prepare(config, script + [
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
    const result = await run();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const events = result.stdout.split(/\r?\n/).map(parseTelemetryLine).filter(e => e?.checkpointPath);
    expect(events.map(e => e?.checkpointPath)).toEqual(['/output/training/training_lora.safetensors']);
    expect(fs.statSync(path.join(folder, 'training_lora.safetensors')).size).toBe(prior.length);
    expect(result.stderr).toContain('optimizer_state.safetensors');
  }, 90_000);

  it('refuses stale files, optimizer state and invalid weights even if the program exits successfully', async () => {
    const run = await prepare(config, [
      'from pathlib import Path', 'out = Path("output")',
      '(out / "optimizer.pt").write_bytes(b"state")',
      '(out / "empty.safetensors").write_bytes(b"")',
      '(out / "bad.safetensors").write_bytes(b"invalid")',
      '(out / "state").mkdir()', '(out / "state" / "weights.ckpt").write_bytes(b"x")',
    ].join('\n'));
    fs.writeFileSync(path.join(job.outputRoot, 'output', 'previous.pt'), 'old');
    const result = await run();
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('"status": "failed"');
    expect(result.stdout).not.toContain('checkpointPath');
    expect(fs.readFileSync(path.join(job.outputRoot, 'output', 'previous.pt'), 'utf8')).toBe('old');
  }, 90_000);

  it('keeps the debug template outside the output tree and returns no production success', async () => {
    const run = await prepare({ ...config, scriptMode: { ...config.scriptMode, templateId: 'python-debug-sim' } }, program);
    const result = await run();
    expect(result.status, result.stderr + result.stdout).toBe(86);
    expect(fs.readdirSync(path.join(job.outputRoot, 'output'))).toEqual([]);
    expect(fs.existsSync(path.join(job.outputRoot, '.stelaxis-debug-sim', 'environment.json'))).toBe(true);
  }, 90_000);

  it('prevents a changed upload from running after validation', async () => {
    const run = await prepare(config, program);
    fs.appendFileSync(path.join(job.outputRoot, '_host_config.json'), ' ');
    const result = await run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('missing job file');
    expect(fs.readdirSync(path.join(job.outputRoot, 'output'))).toEqual([]);
  }, 90_000);

  it('binds a script stop to the published request and a verified weight after normal process exit',async()=>{
    const run=await prepare(config, program+[
      'signal = json.loads(Path(os.environ["STELAXIS_GRACEFUL_STOP_FILE"]).read_text())',
      'print("__STELAXIS_TELEMETRY__ "+json.dumps({"status":"stopped","requestId":signal["requestId"]}))',
    ].join('\n'));
    const command={kind:'graceful_stop' as const,requestId:'stop-fixture-1'};
    const result=await runBash(job.engine.buildControlCommandScript(job.context,command),job.outputRoot);
    expect(result.status,result.stderr).toBe(0);
    const exit=await run();
    expect(exit.status,exit.stderr).toBe(0);
    const lines=exit.stdout.split(/\r?\n/).map(parseTelemetryLine).filter(Boolean);
    expect(lines.at(-1)).toMatchObject({status:'stopped',requestId:command.requestId,
      checkpointPath:'/output/final.safetensors',controlAck:{...command,status:'applied'}});
    expect(fs.existsSync(path.join(job.outputRoot,'.stelaxis_graceful_stop'))).toBe(false);
  },90_000);

  it('interpolates $VAR substrings, clears graceful stop marker, validates custom/gguf artifacts and filters post_train status', async () => {
    const run = await prepare({
      ...config,
      hooks: [
        { stage: 'post_train', language: 'python', postTrainOn: ['completed'],
          script: 'import json, os; from pathlib import Path; e=json.loads(Path(os.environ["STELAXIS_HOOK_EVENT_FILE"]).read_text()); print("HOOK_OK " + "api" + "_key=" + "val123", len(e["artifacts"]))' },
        { stage: 'post_train', language: 'python', postTrainOn: ['failed'],
          script: 'print("SHOULD_NOT_RUN_ON_COMPLETED")' },
      ],
      scriptMode: {
        ...config.scriptMode,
        launchCommand: 'python -I -B "$ENTRY_PATH"',
        env: { ENTRY_PATH: '$STELAXIS_RUN_DIR/fixture.py' },
        artifactExtensions: ['.lora'],
      },
    }, [
      'from pathlib import Path', 'import json, os',
      'assert Path(os.environ["STELAXIS_GRACEFUL_STOP_FILE"]).is_file()',
      'root = Path("output")',
      'header = json.dumps({"demo.weight":{"dtype":"F32","shape":[1],"data_offsets":[0,4]}}).encode()',
      '(root / "custom.lora").write_bytes(len(header).to_bytes(8,"little") + header + bytes([1,0,0,0]))',
      'gguf = b"GGUF" + (3).to_bytes(4,"little") + (1).to_bytes(8,"little") + (0).to_bytes(8,"little") + (1).to_bytes(8,"little") + b"w" + (1).to_bytes(4,"little") + (2).to_bytes(8,"little") + bytes(12) + bytes(16)',
      '(root / "quant.gguf").write_bytes(gguf)',
      '(root / "truncated.gguf").write_bytes(gguf[:-10])',
      'print(" __STELAXIS_TELEMETRY__ "+json.dumps({"status":"stopped","requestId":"wrong-id"}))',
    ].join('\n'));
    const marker = path.join(job.outputRoot, '.stelaxis_graceful_stop');
    fs.writeFileSync(marker, JSON.stringify({ schemaVersion: 1, kind: 'graceful_stop', requestId: 'req-1' }));
    const result = await run();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(result.stdout).toContain('HOOK_OK api_key=__REDACTED__ 2');
    expect(result.stdout).not.toContain('val123');
    expect(result.stdout).not.toContain('SHOULD_NOT_RUN_ON_COMPLETED');
    const paths = result.stdout.split(/\r?\n/).map(parseTelemetryLine).filter(e => e?.checkpointPath).map(e => e?.checkpointPath).sort();
    expect(paths).toEqual(['/output/custom.lora', '/output/quant.gguf']);
    expect(result.stdout.split(/\r?\n/).map(parseTelemetryLine).some(e=>e?.status==='stopped')).toBe(false);
    const receipts = result.stdout.split(/\r?\n/).map(parseTelemetryLine).filter(e => e?.checkpointPath);
    for (const receipt of receipts) {
      expect(receipt?.checkpointSha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(receipt?.checkpointBytes).toBe(fs.statSync(path.join(job.outputRoot, receipt!.checkpointPath!.slice(1))).size);
    }
  }, 90_000);
});
