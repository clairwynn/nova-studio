import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventBus, RunOrchestrator, StelaxisDatabase } from '@stelaxis/core';
import { createStelaxisServer, type StelaxisServerContext } from '../src/app.js';

const headers = { host: '127.0.0.1:8675' };
const dirs: string[] = [];
const servers: StelaxisServerContext[] = [];
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-v3-host-'));
  dirs.push(dir);
  return dir;
}
function install(dir: string, body: string) {
  const folder = path.join(dir, 'plugins', 'sample');
  fs.mkdirSync(path.join(folder, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'stelaxis.plugin.json'), JSON.stringify({
    id: 'ext.sample', name: 'Sample', apiVersion: '3', version: '3.0.0', category: 'workload', description: 'test',
    entry: { server: './dist/server.mjs' }, permissions: [],
    contributes: { group: 'training', navItems: [], settings: [], topbarWidget: false },
  }));
  fs.writeFileSync(path.join(folder, 'dist/server.mjs'), body);
}
async function boot(rootDir: string, legacyDbPath?: string) {
  const server = await createStelaxisServer({ rootDir, dataDir: path.join(rootDir, 'new'), legacyDbPath });
  servers.push(server);
  await server.plugins.discoverAndLoadAll();
  return server;
}
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('V3 activation and resource ownership', () => {
  it('registers live capabilities atomically, serves PATCH, and releases subscriptions and locks', async () => {
    const root = temp();
    install(root, `
      export default { activate(ctx) {
        ctx.registry.registerResourceRefProvider(() => [{resourceType:'dataset',resourceId:'d', refLabel:'训练 A'}]);
        ctx.registry.registerDatasetTaggerProvider({ id:'tags' });
        ctx.registry.registerDatasetCollectorProvider({ id:'catalog' });
        ctx.registry.registerComfyWorkload({ id:'comfy' });
        ctx.registerRoute({ method:'PATCH',path:'/run/:id',handler(req) {
          const lock=ctx.runs.acquireSessionLock('endpoint',req.params.id,'训练 A');
          return {status:lock?200:409,body:{ok:!!lock, owner:ctx.runs.getSessionLockOwner('endpoint')}};
        }});
      }};
    `);
    const { app, plugins, registry, runs } = await boot(root);
    const patch = (id: string) => app.inject({ method: 'PATCH', url: '/api/plugins/ext.sample/run/' + id, headers });
    const caps = async () => (await app.inject({ method: 'GET', url: '/api/core/capabilities', headers })).json();
    expect(await caps()).toMatchObject({
      datasetTaggers: [{ id:'tags' }], datasetCollectors: [{ id:'catalog' }], comfyWorkloads:[{ id:'comfy' }],
    });
    expect(await registry.listResourceRefs('dataset', 'd')).toEqual([{ resourceType:'dataset', resourceId:'d', refLabel:'训练 A' }]);
    expect(await registry.listResourceRefs('checkpoint', 'd')).toEqual([]);
    expect((await patch('one')).json()).toEqual({ ok:true, owner:{ ownerRunId:'one',label:'训练 A' } });
    expect((await patch('two')).statusCode).toBe(409);
    await plugins.disablePlugin('ext.sample');
    expect(runs.getSessionLockOwner('endpoint')).toBeNull();
    expect(await caps()).toMatchObject({ datasetTaggers:[],datasetCollectors:[],comfyWorkloads:[] });
    expect(await registry.listResourceRefs('dataset','d')).toEqual([]);
    await plugins.enablePlugin('ext.sample');
    expect((await patch('two')).statusCode).toBe(200);
    await plugins.reloadPlugin('ext.sample');
    expect(runs.getSessionLockOwner('endpoint')).toBeNull();
    expect((await registry.listResourceRefs('dataset','d'))).toHaveLength(1);
    expect((await patch('three')).statusCode).toBe(200);
  });

  it('calls deactivate even on a first activation failure and leaves no host registrations', async () => {
    const root = temp();
    install(root, `
      import fs from 'node:fs';
      import path from 'node:path';
      let dest;
      export default { activate(ctx) {
        dest=path.join(ctx.dataDir,'closed.txt');
        ctx.registry.registerResourceRefProvider(() => [{resourceType:'dataset',resourceId:'d', refLabel:'unpublished'}]);
        ctx.runs.acquireSessionLock('endpoint','bad','bad');
        throw new Error('test failure');
      }, deactivate() { fs.appendFileSync(dest,'closed'); } };
    `);
    const { plugins, registry, runs } = await boot(root);
    expect(plugins.getPlugin('ext.sample')?.status).toBe('error');
    expect(fs.readFileSync(path.join(root,'new/plugin-data/ext.sample/closed.txt'),'utf8')).toBe('closed');
    expect(plugins.runtimeCounts()).toEqual({ active:0, routes:0, disposables:0 });
    expect(runs.getSessionLockOwner('endpoint')).toBeNull();
    expect(await registry.listResourceRefs('dataset','d')).toEqual([]);
  });

  it('does not count missing, malformed or stale ownership information as permission to delete', async () => {
    const { registry } = await boot(temp());
    const bad = registry.registerResourceRefProvider(() => { throw new Error('internal'); });
    await expect(registry.listResourceRefs('artifact','a')).rejects.toMatchObject({ code:'RESOURCE_CHECK_UNAVAILABLE' });
    bad.dispose();
    const malformed = registry.registerResourceRefProvider(() => [{ resourceType:'artifact', resourceId:'a', refLabel:'' }]);
    await expect(registry.listResourceRefs('artifact','a')).rejects.toMatchObject({ code:'RESOURCE_CHECK_UNAVAILABLE' });
    malformed.dispose();
    const removed = registry.registerResourceRefProvider(async () => []);
    const result = registry.listResourceRefs('artifact','a');
    removed.dispose();
    await expect(result).rejects.toMatchObject({ code:'RESOURCE_CHECK_UNAVAILABLE' });
  });
});

it('reads a real isolated predecessor database while preventing every host write path to old IDs', async () => {
  const root = temp();
  const file = path.join(root, 'old.db');
  const db = new StelaxisDatabase(file);
  try {
    const runs = new RunOrchestrator(db, new EventBus());
    runs.createRun({ id:'old', kind:'train', title:'历史 01', pluginId:'old.engine', engineId:'old', providerId:'fake',
      status:'running', session:null, autoStop:false, config:{private:'sensitive-test-value'}, metrics:{step:4} });
    runs.appendLog('old', 'info', 'checkpoint saved');
  } finally { db.close(); }
  const original = fs.readFileSync(file);
  install(root, `export default {activate(ctx) {
    ctx.registerRoute({method:'POST',path:'/resume/:id',handler:()=>({status:200,body:{ok:true}})});
  }};`);
  const { app, runs } = await boot(root,file);
  const archive = '/api/core/legacy/runs';
  const res = await app.inject({ method:'GET', url:archive, headers });
  expect(res.statusCode).toBe(200);
  expect(res.body).not.toContain('sensitive-test-value');
  const data = res.json();
  expect(data.runs).toHaveLength(1);
  expect(data.runs[0]).toMatchObject({ legacyReadOnly:true, legacyStatus:'running', status:'stopped',title:'历史 01' });
  const id = encodeURIComponent(data.runs[0].id);
  expect(runs.countActiveRuns()).toBe(0);
  expect(runs.listRuns()).toEqual([]);
  const log = await app.inject({ method:'GET', url:archive+'/'+id+'/logs', headers });
  expect(log.json().logs[0].message).toBe('checkpoint saved');
  for (const method of ['POST','PUT','PATCH','DELETE'] as const) {
    const write = await app.inject({ method, url:archive+'/'+id+'/resume', headers });
    expect(write.statusCode).toBe(409);
    expect(write.json().code).toBe('LEGACY_RUN_READ_ONLY');
  }
  const resume = (key:string,payload:object) => app.inject({method:'POST',url:'/api/plugins/ext.sample/resume/'+key,headers,payload});
  expect((await resume(id,{})).statusCode).toBe(409);
  expect((await resume('new',{sourceRunId:data.runs[0].id})).statusCode).toBe(409);
  expect((await resume('new',{sourceRunId:'current'})).statusCode).toBe(200);
  expect(fs.readFileSync(file).equals(original)).toBe(true);
});
it('keeps the active plugin on invalid force flags and identifies the run on reload', async () => {
  const root = temp();
  install(root, 'export default { activate() {} };');
  const { app, plugins, runs } = await boot(root);
  runs.createRun({ id:'busy', kind:'train', title:'训练 B', pluginId:'ext.sample', engineId:'model',
    providerId:'fake', status:'running', session:null, autoStop:false, config:{}, metrics:{} });
  const request = (action: string, payload: object) =>
    app.inject({ method:'POST', url:'/api/core/plugins/ext.sample/' + action, headers, payload });
  for (const force of ['false', 'true', 1, {}, null]) {
    expect((await request('disable', { force })).statusCode).toBe(400);
  }
  for (const action of ['reload', 'disable']) {
    const res = await request(action, { force:false });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code:'PLUGIN_IN_USE', activeRuns:[{ id:'busy',title:'训练 B' }] });
  }
  expect(plugins.getPlugin('ext.sample')?.status).toBe('active');
});

it('pins active work even after it drops outside the recent five, without copying its config', async () => {
  const { app,runs }=await boot(temp());
  for (let n=0;n<8;n++) {
    runs.createRun({ id:'job-'+n,kind:'train',title:'任务 '+n,pluginId:'ext.work',engineId:'model',providerId:'fake',
      status: n===0 ? 'running' : 'completed',session:null,autoStop:false,config:{ private:'test' },metrics:{} });
  }
  const response=await app.inject({method:'GET',url:'/api/core/runs?limit=5&includeActive=1',headers});
  const body=response.json();
  expect(body.runs).toHaveLength(5);
  expect(body.active).toEqual([{ id:'job-0',title:'任务 0',kind:'train',status:'running' }]);
});
