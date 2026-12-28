import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RemoteFilePayload } from '@stelaxis/plugin-sdk';
import { parseTrainConfig } from '../../src/config/index.js';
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
    expect(names).toContain('stelaxis_train/cli.py');
    expect(names.join(' ')).not.toMatch(/\.env|\.pyc|README|anima|__pycache__/);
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
});
