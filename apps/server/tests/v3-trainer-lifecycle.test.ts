import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { computeSessionKey, type GpuTier, type RunRecord } from '@stelaxis/plugin-sdk';
import { createStelaxisServer, type StelaxisServerContext } from '../src/app.js';
import { registerWorkbenchTests } from './workbenchCases.js';
import { fakeCompute, fixtureEngine, nativeId } from './nativeComputeFixture.js';

const project = fileURLToPath(new URL('../../..', import.meta.url));
const { buildPluginEntry } = createRequire(import.meta.url)('../../../scripts/build-plugins.mjs');
const prefix = 'sx-live-';
const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
const id = 'stelaxis.trainer-studio';
const queue = 'stelaxis.workflow-automation';
const instances = new Set<StelaxisServerContext>();
beforeAll(async () => {
  for (const folder of ['trainer-studio', 'workflow-automation', 'training-engine']) {
    const origin = path.join(project, 'plugins', folder);
    const target = path.join(root, folder === 'training-engine' ? 'native' : 'plugins', folder);
    if (folder === 'training-engine') fs.cpSync(path.join(origin,'runtime'),path.join(target,'runtime'),
      { recursive:true,filter:f=>!f.includes('__pycache__')&&!f.endsWith('.pyc') });
    fs.mkdirSync(path.join(target, 'dist'), { recursive: true });
    const doc = path.join(origin, 'stelaxis.plugin.json');
    const manifest = JSON.parse(fs.readFileSync(doc, 'utf8'));
    fs.copyFileSync(doc, path.join(target, 'stelaxis.plugin.json'));
    for (const role of ['server', 'client']) {
      await buildPluginEntry({ role, source: path.join(origin, 'src', role + (role === 'client' ? '.tsx' : '.ts')),
        output: path.join(target, 'dist', role + '.mjs'), manifest }, { projectRoot: project, sourcemap: false });
    }
  }
}, 120000);
afterEach(async () => {
  for (const s of instances) await s.close();
  instances.clear();
});
afterAll(() => {
  if (!path.basename(root).startsWith(prefix) || path.dirname(fs.realpathSync.native(root)) !== fs.realpathSync.native(os.tmpdir())) {
    throw new Error('unexpected test directory');
  }
  fs.rmSync(root, { force: true, recursive: true, maxRetries: 3 });
});

export type HostWorld = Awaited<ReturnType<typeof boot>>;
async function boot(actual = false) {
  const dir = fs.mkdtempSync(path.join(root, 'case-')), input = path.join(dir, 'input');
  fs.mkdirSync(input);
  fs.writeFileSync(path.join(input, 'a.txt'), 'synthetic');
  fs.writeFileSync(path.join(input, 'a.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=', 'base64'));
  const mock = fakeCompute();
  const builtinPluginsDir = actual ? path.join(root, 'native') : path.join(root, 'plugins');
  if (actual) fs.cpSync(path.join(root, 'plugins'), builtinPluginsDir, { recursive: true });
  const open = async () => {
    const server = await createStelaxisServer({ rootDir: root, builtinPluginsDir, dataDir: path.join(dir, 'db') });
    instances.add(server);
    server.registry.registerComputeProvider(mock.provider);
    if (!actual) server.registry.registerTrainingEngine(fixtureEngine(dir));
    server.registry.registerDatasetProvider({ id: 'fixture.dataset',
      async listDatasets() { return [{ id: 'data', name: '素材', localPath: input, importMode: 'folder', fileCount: 2,
        totalBytes: 120, createdAt: 1 }]; },
      async getDataset(k) { return k === 'data' ? (await this.listDatasets())[0]! : null; },
    });
    await server.plugins.discoverAndLoadAll();
    for (const plugin of actual ? [id, queue, nativeId] : [id, queue]) {
      const entry = server.plugins.getPlugin(plugin);
      expect(entry?.status, entry?.lastError).toBe('active');
    }
    return server;
  };
  let host = await open();
  const workload = () => host.registry.getTrainingWorkload(id)!;
  const post = async (url: string, payload: Record<string, unknown>, plugin = id) => {
    const response = await host.app.inject({ method: 'POST', headers: { host: '127.0.0.1:8675' },
      url: '/api/plugins/' + plugin + url, payload });
    return { status: response.statusCode, body: response.json() as Record<string, unknown> };
  };
  const payload = (hw: GpuTier = 'L4', family = 'anima') => ({
    jobName: 'fixture', datasetId: 'data', datasetProviderId: 'fixture.dataset', engineId: nativeId,
    hardware: hw, providerId: mock.provider.id, autoStopOnFinish: true, expectedAccountId: mock.state.account,
    profileId: family, loraRank: 8, learningRate: 0.0001, steps: 6,
    extraConfig: { stelaxisProofId: 'fake-proof', stelaxisV3: { mode: 'engine', modelPackId: family,
      jobName: 'fixture', steps: 6, optimizer: { lr: 0.0001 }, network: { linearDim: 8 },
      datasets: [{ id: 'data', captionExt: 'txt', resolution: [512], repeats: 1, isReg: false }] } },
  });
  const read = (runId: string) => host.runs.getRun(runId)!;
  const wait = async (runId: string, status: RunRecord['status']) => {
    await vi.waitFor(() => {
      const r = read(runId);
      expect(r.status, r.metrics.message).toBe(status);
      if (status === 'running') expect(mock.watching()).toBe(true);
    }, { timeout: 5000, interval: 25 });
    return read(runId);
  };
  const start = async (body: Record<string, unknown> = payload(), key = 'test:r0') => {
    const r = await workload().startTraining(body, { idempotencyKey: key, expectedAccountId: mock.state.account });
    expect(r.accepted, r.error).toBe(true);
    return wait(r.runId!, 'running');
  };
  async function reopen() {
    await host.close();
    instances.delete(host);
    host = await open();
  }
  return { current: () => host, mock, payload, workload, start, post, wait, read, reopen, input };
}

registerWorkbenchTests(boot);

it('checks an opted-in environment before transferring data and keeps the GPU on failure', async () => {
  const h = await boot();
  expect(h.current().registry.getStorageProvider()).toBeFalsy();
  const input = { ...h.payload('G4'), prepareEnv: true, cache: true, mirror: true };
  const preflight = await h.post('/v3/preflight', input);
  expect(preflight.body.risks).toContainEqual(expect.objectContaining({ code: 'INSTALL_WHEELS' }));
  h.mock.state.installIssue = 'device_count';
  const attempt = await h.workload().startTraining({ ...input, acceptedRiskId: preflight.body.riskId },
    { idempotencyKey: 'environment:fail', expectedAccountId: h.mock.state.account });
  expect(attempt.accepted, attempt.error).toBe(true);
  const end = await h.wait(attempt.runId!, 'failed');
  expect(end.metrics.message).toContain('显卡数量不足');
  expect(h.mock.state).toMatchObject({ releases: 0, launches: 0, uploadedAlbums: 0, uploadedModels: 0 });
}, 30000);

it('recovers a lost launch receipt after restart without a second allocation or launch', async () => {
  const h = await boot();
  h.mock.state.loseLaunchReceipt = true;
  const r = await h.workload().startTraining(h.payload(), { idempotencyKey:'test:lost', expectedAccountId:h.mock.state.account });
  expect(r.accepted).toBe(true);
  const id = r.runId!;
  await vi.waitFor(() => {
    expect(h.read(id).config.launchPending).toBe(true);
    expect(h.read(id).metrics.message).toContain('未确认');
  }, {timeout:5000});
  expect(h.mock.state).toMatchObject({acquired:1,launches:1,releases:0});
  expect(h.mock.watching()).toBe(false);
  await h.reopen();
  await h.current().runs.reconcileActiveRuns();
  const current = await h.wait(id,'running');
  expect(current.config.launchPending).toBe(false);
  expect(h.mock.state).toMatchObject({acquired:1,launches:1,releases:0});
  h.mock.end('completed');
  await h.wait(id,'completed');
  expect(h.mock.state.wrongRelease).toBe(0);
}, 20000);

it('restores a paused run and its lock after restarting the real host, then checks full local delivery', async () => {
  const h = await boot(), r = await h.start();
  const k = computeSessionKey(r.session!);
  const p = { kind: 'pause', requestId: 'one' };
  const send = () => h.post('/v3/runs/' + r.id + '/control', p);
  expect((await Promise.all([send(), send()])).map(x => x.status)).toEqual([200, 200]);
  expect(h.mock.commands).toEqual([{ ...p, ignoreCancel: true }]);
  expect((await h.post('/v3/runs/' + r.id + '/control', { ...p, kind: 'save_now' })).status).toBe(409);
  h.mock.end('paused', 3, 75, true);
  await vi.waitFor(() => expect(h.read(r.id).metrics.verifiedHandoff?.state).toBeTruthy(), { timeout: 5000 });
  const broken = h.read(r.id).metrics.verifiedHandoff!.state!.path;
  fs.writeFileSync(path.join(broken, 'training.safetensors'), 'altered after initial save');
  await vi.waitFor(() => expect(h.mock.watching()).toBe(true), { timeout: 8000 });
  h.mock.end('paused', 3);
  const paused = await h.wait(r.id, 'paused');
  expect(paused.metrics.verifiedHandoff!.state!.path).not.toBe(broken);
  expect(fs.readFileSync(path.join(broken, 'training.safetensors'), 'utf8')).toBe('altered after initial save');
  expect(h.mock.state).toMatchObject({ uploadedAlbums: 1, uploadedModels: 1 });
  expect(paused.finishedAt).toBeNull();
  expect(paused.metrics.verifiedHandoff?.step).toBe(3);
  expect(paused.metrics.verifiedHandoff?.weights.path.split(path.sep)).toContain('checkpoints');
  expect(h.current().runs.getSessionLockOwner(k)?.ownerRunId).toBe(r.id);
  expect(await h.current().registry.listResourceRefs('model_pack', 'anima')).not.toHaveLength(0);
  await h.reopen();
  expect(h.current().runs.getSessionLockOwner(k)?.ownerRunId).toBe(r.id);
  expect((await h.post('/v3/runs/' + r.id + '/resume-input', { resumeStatePath: 'ignored' })).status).toBe(400);
  const next = await h.post('/v3/runs/' + r.id + '/resume-input', {});
  expect(next.status).toBe(200);
  expect(next.body).toMatchObject({ checkpointStep: 3, manifestSha256: paused.metrics.verifiedHandoff?.state?.manifestSha256,
    config: { resumeStatePath: paused.metrics.verifiedHandoff?.state?.path, initWeightsPath: '' } });
  const same = await h.workload().startTraining(h.payload(), { idempotencyKey: 'test:r0' });
  expect(same).toMatchObject({ accepted: true, deduplicated: true, runId: r.id });
  expect(await h.workload().resumeTraining!(r.id)).toMatchObject({ accepted: true });
  await h.wait(r.id, 'running');
  expect(h.mock.state.acquired).toBe(1);
  expect([...h.mock.files.keys()].filter(k => k.includes('-2/resume/'))).toHaveLength(3);
  h.mock.end('completed');
  const final = await h.wait(r.id, 'completed');
  expect(final.metrics.verifiedHandoff?.step).toBe(6);
  expect(h.mock.state.releases).toBe(0);
  expect(h.current().runs.getSessionLockOwner(k)).toBeNull();
  const dir = final.metrics.localOutputPath!;
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'run_manifest.json'), 'utf8'))).toMatchObject({
    schemaVersion: 3, modelPackId: 'anima', completedSteps: 6, datasetNames: ['素材'], runId: r.id,
  });
  expect(fs.existsSync(path.join(dir, 'train.log'))).toBe(true);
}, 30000);

it.each(['terminal', 'manifest', 'exit', 'account', 'G4', 'L4'])('handles %s without unverified release', async variant => {
  const h = await boot();
  const r = await h.start(h.payload(variant === 'G4' ? 'G4' : 'L4', 'moss_image'));
  h.mock.state.corrupt = variant;
  if (variant === 'account') h.mock.state.account = 'changed';
  h.mock.end('completed', 6, variant === 'exit' ? 75 : 0);
  const failed = ['terminal', 'manifest', 'exit'].includes(variant);
  const end = await h.wait(r.id, failed ? 'failed' : 'completed');
  expect(h.mock.state.wrongRelease).toBe(0);
  expect(h.mock.state.releases).toBe(variant === 'L4' ? 1 : 0);
  expect(!!end.metrics.delivered).toBe(!failed);
  if (failed) expect(end.metrics.localOutputPath).toBeUndefined();
}, 20000);

it('keeps actual zero, stale and missing balances distinct, filters video before allocation', async () => {
  const h = await boot();
  for (const [balance, stale, reason] of [[0, false, '没有可用'], [3, true, '过期'], [null, false, '未知']] as const) {
    Object.assign(h.mock.state, { balance, stale });
    const res = await h.post('/v3/preflight', h.payload());
    expect(res.status).toBe(409);
    expect(res.body.error).toContain(reason);
  }
  fs.writeFileSync(path.join(h.input, 'movie.webm'), 'fixture');
  const bad = await h.post('/v3/preflight', h.payload());
  expect(bad.body.error).toContain('视频');
  expect(h.mock.state.acquired).toBe(0);
});

it('selects the next session explicitly when the original one is gone, without duplicating a run', async () => {
  const h = await boot(), r = await h.start(h.payload('L4','krea2'));
  expect(await h.workload().pauseTraining!(r.id)).toMatchObject({ accepted: true });
  h.mock.end('paused', 3);
  await h.wait(r.id, 'paused');
  h.mock.state.session = null;
  const url = '/v3/runs/' + r.id + '/resume';
  expect((await h.post(url, {})).body).toMatchObject({ accepted: false, selectHardware: true, step: 3 });
  expect((await h.post(url, { target: h.payload('A100', 'krea2') })).status).toBe(400);
  expect(h.mock.state.acquired).toBe(1);
  const res = await h.post(url, {
    target: { providerId: h.mock.provider.id, hardware: 'A100', expectedAccountId: h.mock.state.account },
  });
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ accepted: true });
  await h.wait(r.id, 'running');
  expect(h.mock.state.acquired).toBe(2);
  expect(h.current().runs.listRuns({kind:'train'})).toHaveLength(1);
  expect(await h.workload().cancelTraining(r.id)).toMatchObject({ accepted: true });
  expect(h.mock.commands.map(m => [m.kind,m.ignoreCancel])).toEqual([['pause',true],['graceful_stop',true]]);
  h.mock.end('stopped', 5);
  const final = await h.wait(r.id, 'stopped');
  expect(final.metrics.delivered).toBe(true);
  expect(h.mock.state.releases).toBe(0);
}, 20000);

it('launches four ordered stages via the installed queue and workload, with distinct persistent keys', async () => {
  const h = await boot(), q = h.current().registry.getWorkflowPort(queue)!;
  const modes = ['none', 'initWeightsPath', 'resumeStatePath', 'none'] as const;
  const stages = modes.map((handoffMode, i) => {
    const config = h.payload();
    config.steps = config.extraConfig.stelaxisV3.steps = (i + 1) * 3;
    return { title: 'stage-' + i, config, handoffMode };
  });
  const {pipelineId} = await q.enqueuePipeline!({ title: '验收', stages, notifyOnFinish: false });
  const unique = new Set<unknown>();
  for (let i = 0; i < 4; i++) {
    await vi.waitFor(async () => {
      const history = h.current().runs.listRuns({kind:'train'});
      expect(h.mock.state.launches, JSON.stringify([history.map(r=>r.metrics.message),await q.listQueue()])).toBe(i+1);
      expect(h.mock.watching()).toBe(true);
    }, {timeout:5000, interval:40});
    const current = h.current().runs.listRuns({kind:'train'}).find(r=>r.status==='running')!;
    unique.add(current.config._idempotencyKey);
    const files = [...h.mock.files.keys()].filter(f=>f.startsWith(current.remoteRunDir+'/resume/'));
    expect(files).toHaveLength([0,1,3,0][i]!);
    h.mock.end('completed', (i+1)*3);
    await h.wait(current.id, 'completed');
  }
  expect(unique.size).toBe(4);
  await vi.waitFor(async()=>expect((await q.listQueue()).find(row=>row.id===pipelineId)?.status).toBe('completed'));
  expect(h.mock.state.launches).toBe(4);
},30000);

it('uses the built-in engine via the host, requires proof or exact script approval, persists approval across reload, and enforces revocation', async () => {
  const h = await boot(true);
  for (const family of ['krea2','moss_image','anima']) {
    const raw = h.payload('L4',family);
    const check = await h.post('/validate',{config:raw.extraConfig.stelaxisV3},nativeId);
    expect(check.body.ok,JSON.stringify(check.body.errors)).toBe(true);
    const denied = await h.post('/v3/preflight',raw);
    expect(denied.status).toBe(409);
  }
  expect(h.mock.state.acquired).toBe(0);
  const config={mode:'script',jobName:'fixture',datasets:[{id:'data'}],scriptMode:{launchCommand:'python train_fixture.py'}};
  const p={...h.payload('L4','script'),extraConfig:{stelaxisV3:config}};
  expect((await h.post('/v3/preflight',p)).status).toBe(409);
  const valid=await h.post('/validate',{config},nativeId);
  const review=valid.body.executionReview as {sha256:string};
  expect(review).toMatchObject({required:true});
  expect((await h.post('/execution-confirm',{config,sha256:review.sha256,accepted:true},nativeId)).status).toBe(200);
  const report=await h.post('/v3/preflight',p);
  expect(report.status,JSON.stringify(report.body)).toBe(200);
  const bad={...config,scriptMode:{launchCommand:'python different.py'}};
  expect((await h.post('/v3/preflight',{...p,extraConfig:{stelaxisV3:bad}})).status).toBe(409);
  const live=await h.start({...p,acceptedRiskId:report.body.riskId});
  expect(await h.workload().pauseTraining!(live.id)).toMatchObject({accepted:false});
  h.mock.end('completed');
  const done=await h.wait(live.id,'completed');
  expect(done.metrics.verifiedHandoff).toBeUndefined();
  expect(done.metrics.delivered).toBe(true);
  await h.current().plugins.reloadPlugin(nativeId);
  const listApprovals = async () => {
    const response = await h.current().app.inject({ method: 'GET', headers: { host: '127.0.0.1:8675' },
      url: '/api/plugins/' + nativeId + '/hooks/approvals' });
    return { status: response.statusCode, body: response.json() as { approvals: Array<{ sha256: string; scope: string }> } };
  };
  const persisted = await listApprovals();
  expect(persisted.status).toBe(200);
  expect(persisted.body.approvals).toContainEqual(expect.objectContaining({ sha256: review.sha256, scope: 'script' }));
  expect((await h.post('/v3/preflight', p)).status).toBe(200);
  expect((await h.post('/v3/preflight', { ...p, extraConfig: { stelaxisV3: bad } })).status).toBe(409);
  const revoked = await h.current().app.inject({ method: 'DELETE', headers: { host: '127.0.0.1:8675' },
    url: '/api/plugins/' + nativeId + '/hooks/approvals/' + review.sha256 });
  expect(revoked.statusCode).toBe(200);
  expect(revoked.json()).toMatchObject({ ok: true, revoked: true });
  expect((await listApprovals()).body.approvals).toEqual([]);
  expect((await h.post('/v3/preflight', p)).status).toBe(409);
  await h.current().plugins.reloadPlugin(nativeId);
  expect((await h.post('/v3/preflight', p)).status).toBe(409);
},30000);

it('subtracts use before this task and the paused interval from a reused session meter',async()=>{
  const h=await boot();
  const {state}=h.mock;
  state.session={...h.mock.live('L4',8),estimatedSpendCu:13};
  const run=await h.start({...h.payload(),reuseSession:state.session.id});
  state.session!.estimatedSpendCu=15;
  h.mock.end('paused',3);
  expect((await h.wait(run.id,'paused')).metrics.estimatedRunCu).toBe(2);
  state.session!.estimatedSpendCu=17;
  expect((await h.workload().resumeTraining!(run.id)).accepted).toBe(true);
  await h.wait(run.id,'running');
  state.session!.estimatedSpendCu=19.5;
  h.mock.end('completed');
  const final=await h.wait(run.id,'completed');
  expect(final.metrics.estimatedRunCu).toBe(4.5);
  expect(final.metrics.spentCu).toBeUndefined();
  expect(state.releases).toBe(0);
},20000);
