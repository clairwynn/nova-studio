import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RemoteFilePayload } from '@stelaxis/plugin-sdk';
import { parseTrainConfig, validateTrainConfig } from '../../src/config/index.js';
import { executionReview } from '../../src/hooks/hookRunner.js';
import { buildJobFiles } from '../../src/runtime/jobFiles.js';
import { trustedJob } from './approvedFixture.js';
import { jobFixture } from './jobFixture.js';

let job: ReturnType<typeof jobFixture>;
beforeEach(() => { job = jobFixture(); });
afterEach(() => { job.dispose(); });
const example = {
  modelPackId: 'moss_image', steps: 4, modelOverridePath: 'D:\\personal\\moss.safetensors',
  datasets: [{ localPath: 'D:\\private\\my-album' }], assets: [{ role: 'vae', path: 'D:\\personal\\VAE' }],
};
function readFile(files: RemoteFilePayload[], name: string) {
  const file = files.find((f) => path.posix.basename(f.remotePath) === name);
  if (!file) throw new Error('missing ' + name);
  return file.content;
}

describe('V3 remote training job compiler', () => {
  it('uploads only reviewed runtime bytes and uses the remote dataset path and asset map', async () => {
    const { engine, context } = job;
    const spec = job.make(example);
    const files = engine.buildJobFiles(spec, context);
    expect(files.every((f) => f.mode === '0600')).toBe(true);
    const cfg = JSON.parse(readFile(files, 'config.json'));
    expect(cfg).toMatchObject({
      schemaVersion: 3, modelPackId: 'moss_image', steps: 4, modelOverridePath: '', assets: [],
      datasets: [{ localPath: context.remoteDatasetDir }], hooks: [],
    });
    expect(cfg).not.toHaveProperty('rawOverride');
    expect(JSON.parse(readFile(files, 'assets.json'))).toEqual({ repo: '/content/models/weights' });
    expect(JSON.stringify(files)).not.toMatch(/PRIVATE_CONTEXT_ONLY|my-album|personal|legacy/);
    expect(files.some((f) => f.remotePath.endsWith('/provenance.json'))).toBe(false);
    const entries: { path: string; content: string }[] = JSON.parse(gunzipSync(Buffer.from(readFile(files, 'runtime.pack'), 'base64')).toString());
    const names = entries.map((x) => x.path);
    expect(names).toContain('stelaxis_train/model_packs/builtin/moss_image/lib/分词.py');
    expect(names).toContain('stelaxis_train/model_packs/builtin/moss_image/README.md');
    expect(names).toContain('stelaxis_train/cli.py');
    expect(names.join(' ')).not.toMatch(/\.env|\.pyc|anima|__pycache__/);
    expect(()=>engine.buildLaunchScript(spec, context)).toThrow(/来源/);
    expect(()=>engine.buildSmokeTestScript!(spec, context)).toThrow(/来源/);
    spec.extraConfig.stelaxisProofId = await trustedJob(job);
    const payload = JSON.parse(readFile(engine.buildJobFiles(spec, context),'provenance.json'));
    expect(payload).toMatchObject({schemaVersion:1,family:'moss_image',variant:'base',artifactSha256:'a'.repeat(64)});
    const script = engine.buildLaunchScript(spec, context);
    expect(script).toContain('train.exit');
    expect(script).not.toMatch(/PRIVATE_CONTEXT_ONLY|my-album/);
    const smoke = engine.buildSmokeTestScript!(spec, context);
    expect(smoke).toContain("'--probe-id' 'sample-one'");
    expect(smoke).toContain("'--run-id' 'test-run'");
    expect(smoke).not.toContain('train.exit.tmp');
    expect(smoke).not.toContain('__STELAXIS_SMOKE_RESULT__');
  });

  it('preserves dataset ordering and requires explicit remote resume binding', () => {
    const config = { ...example, datasets: [{ id: 'a' }, { id: 'b', isReg: true }], resumeStatePath: 'C:\\private\\state' };
    const spec = job.make(config);
    expect(() => buildJobFiles(spec, job.context, job.services)).toThrow();
    spec.resumeCheckpointPath = job.context.remoteRunDir + '/resume/state';
    const files = buildJobFiles(spec, job.context, job.services);
    expect(JSON.parse(readFile(files, 'config.json'))).toMatchObject({
      resumeStatePath: spec.resumeCheckpointPath,
      datasets: [{ localPath: job.context.remoteDatasetDir + '/0' }, { localPath: job.context.remoteDatasetDir + '/1' }],
    });
  });

  it('does not trust missing assets, foreign task ids, unapproved packages or stale compatibility fields', async () => {
    const { context, engine } = job;
    const missing = job.make(example);
    delete missing.extraConfig.stelaxisAssets;
    expect(() => engine.buildJobFiles(missing, context)).toThrow();
    expect(() => engine.buildJobFiles(job.make(undefined), context)).toThrow();
    expect(() => engine.buildJobFiles(job.make(example), { ...context, runId: 'other' })).toThrow();
    expect(() => engine.buildJobFiles(job.make(example), { ...context, remoteOutputDir: '/tmp' })).toThrow();
    const untrusted = await engine.importModelPack(job.source);
    const spec = job.make({ ...example, modelPackId: untrusted.id });
    expect(() => engine.buildJobFiles(spec, context)).toThrow(/确认/);
    const review = await job.store.reviewModelPack(untrusted.id);
    await job.store.confirmModelPack({ packId: untrusted.id, sha256: review.sha256, installationId: review.installationId, accepted: true });
    expect(engine.buildJobFiles(spec, context)).toHaveLength(5);
    fs.appendFileSync(path.join(job.userDir, untrusted.id, 'adapter.py'), '# changed');
    expect(() => engine.buildJobFiles(spec, context)).toThrow();
  });

  it('binds explicit code confirmation to the current configuration and refuses implicit execution', () => {
    const cfg = { ...example, hooks: [{ stage: 'pre_train', language: 'python', script: 'print(1)' }] };
    const before = job.make(cfg);
    expect(() => job.engine.buildJobFiles(before, job.context)).toThrow(/尚未确认/);
    const approved = job.approve(cfg);
    expect(job.engine.buildJobFiles(approved, job.context)).toHaveLength(5);
    const changed = parseTrainConfig({ ...cfg, hooks: [{ ...cfg.hooks[0], script: 'print(2)' }] });
    const oldDigest = executionReview(parseTrainConfig(cfg)).sha256;
    expect(() => job.services.approvals.confirm(changed, oldDigest)).toThrow();
    expect(() => job.engine.buildJobFiles(job.make(changed), job.context)).toThrow(/尚未确认/);
  });

  it('keeps dependency setup opt-in and binds the optimizer grant for the probe and run', async () => {
    const optimizer = { type: 'torch.optim.RMSprop' };
    const cfg = { ...example, optimizer };
    const { engine, context } = job;
    expect(() => engine.buildJobFiles(job.make(cfg), context)).toThrow(/尚未确认/);
    const spec = job.approve(cfg);
    spec.extraConfig.stelaxisProofId = await trustedJob(job);
    const host = JSON.parse(readFile(engine.buildJobFiles(spec, context), '_host_config.json'));
    expect(host.approvedOptimizer).toBe(optimizer.type);
    expect(engine.buildSmokeTestScript!(spec, context)).toContain("'--approved-optimizer' 'torch.optim.RMSprop'");
    expect(engine.buildInstallScript(context, spec)).not.toContain('venv.EnvBuilder');
    spec.extraConfig.__stelaxisPrepareEnv = true;
    expect(engine.buildInstallScript(context, spec)).toContain('--only-binary=:all:');
    expect(engine.buildLaunchScript(spec, context)).not.toContain('venv.EnvBuilder');
    expect(engine.buildLaunchScript(spec, context)).toContain('environment_changed');
  });

  it('blocks missing CLI files and suspicious module contents before uploading any engine code', () => {
    const { context, engine, sourceRoot } = job;
    fs.writeFileSync(path.join(sourceRoot, 'cli.py'), '');
    expect(() => engine.buildJobFiles(job.make(example), context)).toThrow(/缺少/);
    fs.writeFileSync(path.join(sourceRoot, 'cli.py'), 'key = "hf_' + 'a'.repeat(25) + '"');
    expect(() => engine.buildJobFiles(job.make(example), context)).toThrow(/非公开/);
  });

  it('caches runtime bundles by (mtime, size) across async launches and invalidates on runtime edits', async () => {
    const { context, engine, sourceRoot } = job;
    const spec = job.make(example);
    spec.extraConfig.stelaxisProofId = await trustedJob(job);
    const first = await engine.buildLaunchBundle!(spec, context);
    const second = await engine.buildLaunchBundle!(spec, context);
    expect(readFile(first.files, 'runtime.pack')).toBe(readFile(second.files, 'runtime.pack'));
    fs.writeFileSync(path.join(sourceRoot, 'extra_module.py'), 'VALUE = 1\n');
    const third = await engine.buildLaunchBundle!(spec, context);
    expect(readFile(third.files, 'runtime.pack')).not.toBe(readFile(first.files, 'runtime.pack'));
    const entries: { path: string }[] = JSON.parse(
      gunzipSync(Buffer.from(readFile(third.files, 'runtime.pack'), 'base64')).toString(),
    );
    expect(entries.map((entry) => entry.path)).toContain('stelaxis_train/extra_module.py');
  });

  it.each(['diffusers-entrypoint', 'kohya-entrypoint'])('checks only actual template variables before allocation and compilation for %s', templateId => {
    const script = (launchCommand: string, env: Record<string, string> = {}) => ({
      mode: 'script', datasets: [{ id: 'fixture' }], scriptMode: { templateId, launchCommand, env },
    });
    for (const cfg of [
      script('python custom.py'), script('python "$TRAIN_ENTRYPOINT"', { TRAIN_ENTRYPOINT: 'custom.py' }),
      script('python custom.py --model "$' + '{BASE_MODEL}"', { BASE_MODEL: 'model' }),
      script('python custom.py --model "$BASE_MODEL_PATH"', { BASE_MODEL_PATH: 'model' }),
    ]) {
      expect(validateTrainConfig(cfg).ok).toBe(true);
      const spec = job.approve(cfg);
      expect(job.engine.prepareTraining!(cfg).mode).toBe('script');
      expect(readFile(job.engine.buildJobFiles(spec, job.context), '_host_config.json')).toContain('launchCommand');
    }
    const missing = script('python "$TRAIN_ENTRYPOINT" --model "$' + '{BASE_MODEL}"', { BASE_MODEL: ' ' });
    expect(validateTrainConfig(missing).errors.map(e => e.field)).toEqual(['scriptMode.env.TRAIN_ENTRYPOINT', 'scriptMode.env.BASE_MODEL']);
    expect(() => job.engine.prepareTraining!(missing)).toThrow('TRAIN_ENTRYPOINT');
    expect(() => job.engine.buildJobFiles(job.approve(missing), job.context)).toThrow('训练参数');
  });

  it('preserves script config filename, writes up to 5 auxiliary files and falls back to template default regexes', () => {
    const aux = Array.from({ length: 5 }, (_, i) => ({ filename: `extra_${i}.cfg`, content: `idx=${i}\n` }));
    const cfg = {
      mode: 'script', horizonMode: 'epochs', epochs: 3, batchSize: 2, gradAccum: 8, seed: 42,
      datasets: [{ id: 'a', resolution: [512, 768] }, { id: 'b', resolution: [768, 1024] }],
      scriptMode: {
        templateId: 'diffusers-entrypoint', launchCommand: 'python "$TRAIN_ENTRYPOINT"',
        env: { TRAIN_ENTRYPOINT: '$STELAXIS_RUN_DIR/train.py', BASE_MODEL: '/models/base' },
        configFile: { filename: 'custom_train.yaml', format: 'yaml', content: 'rank: 16\n' },
        auxiliaryConfigFiles: aux, artifactExtensions: ['.lora', '.lora'],
        stepRegex: '', lossRegex: '',
      },
    };
    const files = job.engine.buildJobFiles(job.approve(cfg), job.context);
    expect(readFile(files, 'custom_train.yaml')).toBe('rank: 16\n');
    for (let i = 0; i < 5; i++) expect(readFile(files, `extra_${i}.cfg`)).toBe(`idx=${i}\n`);
    const host = JSON.parse(readFile(files, '_host_config.json'));
    expect(host.artifactExtensions).toEqual(['.lora']);
    expect(host.logRegex.stepRegex).toContain('step');
    expect(host.logRegex.lossRegex).toContain('loss');
    expect(host.env).toMatchObject({
      STELAXIS_STEPS: '0', STELAXIS_EPOCHS: '3', STELAXIS_HORIZON_MODE: 'epochs',
      STELAXIS_LIMIT_FLAG: '--num_train_epochs', STELAXIS_LIMIT_VALUE: '3',
      STELAXIS_BATCH_SIZE: '2', STELAXIS_GRAD_ACCUM: '8', STELAXIS_SEED: '42',
      STELAXIS_RESOLUTION: '512', STELAXIS_RESOLUTIONS: '512,768,1024',
      STELAXIS_CONFIG_FILE: job.context.remoteRunDir + '/custom_train.yaml',
      STELAXIS_MODELS_DIR: job.context.remoteRunDir + '/models',
      STELAXIS_GRACEFUL_STOP_FILE: job.context.remoteRunDir + '/.stelaxis_graceful_stop',
    });
  });
});
