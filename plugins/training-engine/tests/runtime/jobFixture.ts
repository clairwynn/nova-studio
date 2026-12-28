import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { RemoteFilePayload, RemoteTrainContext, TrainJobSpec } from '@stelaxis/plugin-sdk';
import { parseTrainConfig } from '../../src/config/index.js';
import { createTrainingEngine } from '../../src/engine.js';
import { ExecutionApprovals, executionReview } from '../../src/hooks/hookRunner.js';
import { ENGINE_ID } from '../../src/runtime/security.js';
import { fixture } from '../packs/fixtures.js';

export function jobFixture() {
  const env = fixture();
  const approvals = new ExecutionApprovals();
  const root = path.join(env.root, 'isolated run');
  const source = path.join(env.root, 'runtime/stelaxis_train');
  fs.mkdirSync(root);
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(path.join(root, 'dataset'));
  for (const file of ['cli.py', 'trainer.py', 'training_session.py']) {
    fs.writeFileSync(path.join(source, file), 'raise RuntimeError("fixture cannot train")\n');
  }
  fs.mkdirSync(path.join(source, '__pycache__'));
  fs.writeFileSync(path.join(source, '__pycache__', 'unrelated.pyc'), 'ignored');
  fs.writeFileSync(path.join(source, '.env'), 'ignored');
  const services = { pluginRoot: env.root, packs: env.store, approvals };
  const engine = createTrainingEngine(services);
  const run = root.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_all, drive: string) => '/' + drive.toLowerCase());
  const context: RemoteTrainContext = {
    runId: 'test-run', remoteRunDir: run, remoteDatasetDir: run + '/dataset', remoteOutputDir: run + '/output',
    remoteSecretsPath: run + '/secrets.env', hfToken: 'PRIVATE_CONTEXT_ONLY',
  };
  const make = (config: unknown): TrainJobSpec => ({
    runId: context.runId, engineId: ENGINE_ID, recipeId: 'unused', jobName: 'legacy', datasetId: 'ds', datasetName: 'unused',
    datasetRemotePath: run + '/dataset', steps: 77, learningRate: 0.004, loraRank: 12, resolution: 768, triggerWord: 'old',
    batchSize: 10, gradAccum: 4, saveEvery: 5, disableSampling: true, cacheTextEmbeddings: false,
    extraConfig: {
      steps: 999, stelaxisV3: config, stelaxisAssets: { repo: '/content/models/weights' }, __stelaxisSmokeProbeId: 'sample-one',
    },
  });
  const approve = (input: unknown) => {
    const parsed = parseTrainConfig(input);
    approvals.confirm(parsed, executionReview(parsed).sha256);
    return make(parsed);
  };
  const write = (files: RemoteFilePayload[]) => {
    for (const file of files) {
      if (path.posix.dirname(file.remotePath) !== run) throw new Error('upload outside run');
      fs.writeFileSync(path.join(root, path.posix.basename(file.remotePath)), file.content);
    }
  };
  return { ...env, context, sourceRoot: source, outputRoot: root, engine, services, make, approve, write };
}

export function runBash(script: string, cwd: string) {
  const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git/bin/bash.exe') : 'bash';
  const env = { PATH: path.dirname(bash) + path.delimiter + process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: process.env.TEMP, TMP: process.env.TMP,
    HOME: cwd, LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' };
  const result = spawnSync(bash, ['--noprofile', '--norc', '-s'], {
    cwd, env, windowsHide: true, input: script, encoding: 'utf8', timeout: 30_000,
  });
  if (result.error || result.signal || result.status == null) throw result.error ?? new Error(String(result.signal));
  return result;
}
