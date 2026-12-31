import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ComputeProvider, ComputeSession, PluginContext, StorageFavorite } from '@stelaxis/plugin-sdk';
import { verifyCloudAsset } from '../src/assetPreflight.js';
import { indexModels, inspectWorkflows } from '../src/workflowInspection.js';
import { backups } from '../src/backup.js';
import { handleDeployFailure } from '../src/comfyLifecycleOps.js';
import { ComfyLaunchRequestSchema } from '../src/comfyPresets.js';
import { acquireForDeploy } from '../src/deployment.js';
import { readProviderPendingAllocations } from '../src/comfyProviderInspect.js';
import { normalizeComfyFallbacks } from '../src/fallbackTiers.js';
import { validateHttpsRepoUrl } from '../src/helpers.js';
import { inspectPython } from '../src/remote.js';

const signal=new AbortController().signal;
const digest='f'.repeat(64);
const bytes=(value:unknown)=>JSON.stringify(value);
const localDir=()=>fs.mkdtempSync(path.join(os.tmpdir(),'comfy-next-fixture-'));
const asset={role:'vae',sourceType:'huggingface',repoOrUrl:'fixture/weights',revision:'main',filename:'a.safetensors',targetSubdir:'vae',requiresAuth:false} as const;

it('does not let an empty provider list erase pending entries seen in the snapshot',async()=>{
  const row={accountId:'acct',sessionName:'vm',endpoint:'ep',hardware:'L4'};
  const provider={listPendingAllocations:()=>[]} as unknown as ComputeProvider;
  const snapshot={pendingAllocations:[row]} as unknown as Parameters<typeof readProviderPendingAllocations>[1];
  await expect(readProviderPendingAllocations(provider,snapshot)).resolves.toMatchObject([row]);
  await expect(readProviderPendingAllocations({...provider,listPendingAllocations:()=>{throw new Error('offline');}},snapshot))
    .rejects.toThrow('offline');
});

it('checks local output contents before a backup stop, recovers changed copies and keeps the session if unrecoverable',async()=>{
  const root=localDir();
  try{
    const content='abc',sha256=createHash('sha256').update(content).digest('hex');
    const row={name:'test.png',bytes:content.length,sha256,tag:'same'};
    let present=true;
    const exec=vi.fn(async(_session:ComputeSession,script:string)=>{
      const args=JSON.parse(Buffer.from(script.split('\n')[1]!.split(' ')[4]!,'base64').toString()) as {seen:Record<string,unknown>};
      return {ok:true,exitCode:0,stdout:'STELAXIS_COMFY:'+bytes({workflows:[],nodes:[],outputs:present&&!args.seen[row.name]?[row]:[]}),stderr:''};
    });
    const downloadFile=vi.fn(async(_session:ComputeSession,_remote:string,dest:string)=>fs.writeFileSync(dest,content));
    const provider={exec,downloadFile} as unknown as ComputeProvider;
    const ctx={dataDir:root,events:{emit:vi.fn()},registry:{getStorageProvider:()=>null}} as unknown as PluginContext;
    const backup=backups(ctx,'fixture',{provider,session:{} as ComputeSession,signal},'/content/fixture/output',root);
    await backup.refresh();
    const original=backup.preview(sha256);
    fs.writeFileSync(original,'xyz');
    await backup.refresh([],true);
    expect(fs.readFileSync(original,'utf8')).toBe('xyz');
    const recovered=backup.preview(sha256);
    expect(fs.readFileSync(recovered,'utf8')).toBe(content);
    expect(downloadFile).toHaveBeenCalledTimes(2);
    fs.unlinkSync(recovered);
    present=false;
    await expect(backup.refresh([],true)).rejects.toThrow(/保留会话/);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

it('only asks storage for scoped source checks and trusts linked size or a verified HF revision',async()=>{
  const checkSourceAccess=vi.fn(async()=>({ok:true,detail:'fixture',metadata:{linkedSize:4096,contentLength:10,repoCommit:'a'.repeat(40)}}));
  const result=await verifyCloudAsset({checkSourceAccess},asset,{signal,preferMirror:true});
  expect(checkSourceAccess).toHaveBeenCalledWith(expect.objectContaining({requiresAuth:false,preferMirror:true,filename:'a.safetensors'}));
  const request=checkSourceAccess.mock.calls[0] as unknown[];
  expect(request[0]).not.toHaveProperty('token');
  expect(result.asset.revision).toBe('a'.repeat(40));
  expect(result.approxBytes).toBe(4096);
  await verifyCloudAsset({checkSourceAccess},{...asset,sourceType:'modelscope',requiresAuth:true},{signal});
  expect(checkSourceAccess).toHaveBeenLastCalledWith(expect.objectContaining({requiresAuth:true,preferMirror:false}));
  await expect(verifyCloudAsset({checkSourceAccess},{...asset,sourceType:'direct_url',repoOrUrl:'https://fixture.invalid/file?cookie=bad'},{}))
    .rejects.toThrow(/无凭据/);
  expect(checkSourceAccess).toHaveBeenCalledTimes(2);
});

it('keeps local model identity across timestamp-only changes while recomputing converted file contents',async()=>{
  const root=localDir(),folder=path.join(root,'vae'),model=path.join(folder,'a.safetensors');
  try{
    fs.mkdirSync(folder);
    fs.writeFileSync(model,'fake');
    const [first]=[...(await indexModels(root,true,signal)).values()];
    fs.utimesSync(model,new Date(1_000),new Date(1_000));
    const [second]=[...(await indexModels(root,true,signal)).values()];
    expect(second?.item).toEqual(first?.item);
    fs.writeFileSync(model,'new!');
    const [edited]=[...(await indexModels(root,true,signal)).values()];
    expect(edited?.item.id).toBe(first?.item.id);
    expect(edited?.item.sha256).not.toBe(first?.item.sha256);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

it('initializes existing workflow baseline and sends every output fingerprint past 220',async()=>{
  const root=localDir(),dir=path.join(root,'backups');
  try{
    fs.mkdirSync(dir);
    const outputs=Array.from({length:221},(_,i)=>({name:i+'.png',bytes:1,sha256:digest,tag:'a',local:i+'.png'}));
    fs.writeFileSync(path.join(dir,'fixture.json'),bytes({workflows:{},nodes:{},outputs}));
    const exec=vi.fn(async(_session:unknown,script:string)=>{
      const encoded=script.match(/python3 -I -B - ([A-Za-z0-9+/=]+)/)?.[1];
      expect(encoded).toBeTruthy();
      expect(Object.keys(JSON.parse(Buffer.from(encoded!,'base64').toString()).seen)).toHaveLength(221);
      return {ok:true,exitCode:0,stdout:'STELAXIS_COMFY:'+bytes({workflows:[{name:'old.json',bytes:90,sha256:digest,tag:'b'}],nodes:[],outputs:[]}),stderr:''};
    });
    const downloadFile=vi.fn();
    const provider={exec,downloadFile} as unknown as ComputeProvider;
    const session={} as ComputeSession;
    const ctx={dataDir:root,events:{emit:vi.fn()},registry:{getStorageProvider:()=>null}} as unknown as PluginContext;
    const backup=backups(ctx,'fixture',{provider,session,signal},'/content/fixture/output',root);
    await backup.refresh();
    expect(backup.status()).toMatchObject({dirtyWorkflows:0,dirtyNodes:0,outputCount:221});
    expect(downloadFile).not.toHaveBeenCalled();
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

it('retains a potentially started service on tunnel failure and releases only a separately confirmed fresh allocation',async()=>{
  const session:ComputeSession={id:'vm',name:'vm',providerId:'fixture',hardware:'L4',accountId:'acct',endpoint:'fixture-ep',
    startedAt:'2026-01-01T00:00:00Z',reused:false,status:'running'};
  const releaseConfirmedSession=vi.fn(),closePortForward=vi.fn(async()=>{});
  const provider={id:'fixture',releaseConfirmedSession,closePortForward,getOverview:async()=>({
    connected:true,canMutate:true,sessionsFresh:true,activeAccountId:'acct',sessions:[session],
  })} as unknown as ComputeProvider;
  const ctx={events:{emit:vi.fn()},runs:{appendLog:vi.fn(),updateRun:vi.fn()}} as unknown as PluginContext;
  const ctrl={runId:'fixture',epoch:1,abort:new AbortController(),deploying:true};
  const request={presetId:'standard-image',hardware:'L4' as const,localPort:8188};
  const common={ctx,runId:'fixture',ctrl,provider,session,accountId:'acct',req:request,localPort:8188,
    isStale:()=>false,canRollbackForward:()=>true,err:new Error('fixture failure')};
  await handleDeployFailure({...common,comfyStarted:true,forwardOpened:true});
  expect(closePortForward).toHaveBeenCalledWith(8188);
  expect(releaseConfirmedSession).not.toHaveBeenCalled();
  await handleDeployFailure({...common,comfyStarted:false,forwardOpened:false});
  expect(releaseConfirmedSession).toHaveBeenCalledOnce();
  await handleDeployFailure({...common,comfyStarted:false,forwardOpened:false,session:{...session,reused:true}});
  expect(releaseConfirmedSession).toHaveBeenCalledOnce();
});

it('freezes an explicitly selected local weight and derives precision from its real tensor header', async () => {
  const {readLocalModelPrecision,selectedLocalModels}=await import('../src/localModelSelection.js');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'comfy-explicit-model-'));
  try {
    const folder=path.join(root,'vae');
    fs.mkdirSync(folder);
    const file=path.join(folder,'fixture.safetensors');
    const header=Buffer.from(JSON.stringify({first:{dtype:'BF16',shape:[1],data_offsets:[0,2]},
      second:{dtype:'F32',shape:[1],data_offsets:[2,6]}}));
    const prefix=Buffer.alloc(8);
    prefix.writeBigUInt64LE(BigInt(header.length));
    const content=Buffer.concat([prefix,header,Buffer.alloc(6)]);
    fs.writeFileSync(file,content);
    const signal=new AbortController().signal;
    const models=await indexModels(root,false,signal);
    const id=[...models.keys()][0]!;
    await expect(selectedLocalModels(root,[id],signal)).resolves.toEqual([
      {id,folder:'vae',file:'fixture.safetensors',bytes:content.length,sha256:expect.stringMatching(/^[a-f0-9]{64}$/)},
    ]);
    await expect(readLocalModelPrecision(file,content.length,signal)).resolves.toEqual([
      {dtype:'F32',bytes:4},{dtype:'BF16',bytes:2},
    ]);
    fs.truncateSync(file,content.length-1);
    await expect(readLocalModelPrecision(file,content.length-1,signal)).rejects.toThrow('不完整');
    await expect(selectedLocalModels(root,[id],signal)).rejects.toThrow('重新选择');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

it('validates downgrade-only ComfyUI fallbackTiers and safely handles fallback deploy/rollback without G4 or upgrades', async () => {
  expect(normalizeComfyFallbacks('H100', ['G4', 'A100', 'T4', 'L4'], 20_000)).toEqual(['A100', 'L4']);
  expect(ComfyLaunchRequestSchema.safeParse({ hardware: 'H100', fallbackTiers: ['A100', 'L4'] }).success).toBe(true);
  expect(ComfyLaunchRequestSchema.safeParse({ hardware: 'L4', fallbackTiers: ['A100'] }).success).toBe(false);
  expect(ComfyLaunchRequestSchema.safeParse({ hardware: 'H100', fallbackTiers: ['G4'] }).success).toBe(false);
  expect(ComfyLaunchRequestSchema.safeParse({ hardware: 'G4', fallbackTiers: ['H100'] }).success).toBe(false);
  expect(ComfyLaunchRequestSchema.safeParse({ hardware: 'H100', minVramMib: 20_000, fallbackTiers: ['T4'] }).success).toBe(false);

  const fallbackSession: ComputeSession = {
    id: 'vm-l4', name: 'vm-l4', providerId: 'fixture', hardware: 'L4', accountId: 'acct', endpoint: 'ep-l4',
    startedAt: '2026-01-01T00:00:00Z', reused: false, status: 'running', vramMib: 22_500,
  };
  const overview = {
    connected: true, canMutate: true, sessionsFresh: true, activeAccountId: 'acct',
    accounts: [{ id: 'acct', active: true, balanceCu: 20, stale: false }], sessions: [fallbackSession],
  };
  const acquire = vi.fn(async () => fallbackSession);
  const releaseConfirmedSession = vi.fn(async () => ({ ok: true }));
  const provider = {
    id: 'fixture', supportsAccountBoundAcquire: true, acquire, releaseConfirmedSession,
    closePortForward: vi.fn(async () => {}), getOverview: async () => overview,
  } as unknown as ComputeProvider;
  const ctx = { events: { emit: vi.fn() }, runs: { appendLog: vi.fn(), updateRun: vi.fn() } } as unknown as PluginContext;
  const ctrl = { runId: 'fixture', epoch: 1, abort: new AbortController(), deploying: true };
  const req = { presetId: 'standard-image', hardware: 'H100' as const, fallbackTiers: ['A100', 'L4'] as ('A100' | 'L4')[], localPort: 8188 };

  const acquired = await acquireForDeploy(ctx, provider, 'fixture', req, ctrl, {}, () => {}, overview as never, 'idem-fb-1', () => false);
  expect(acquired.hardware).toBe('L4');
  expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ hardware: 'H100', fallbackTiers: ['A100', 'L4'] }), expect.any(Function), ctrl.abort.signal);

  // If deploy fails before comfyStarted on an authorized downgrade fallback, rollbackStartup releases it cleanly
  await handleDeployFailure({
    ctx, runId: 'fixture', ctrl, provider, session: fallbackSession, accountId: 'acct', req, localPort: 8188,
    comfyStarted: false, forwardOpened: false, isStale: () => false, canRollbackForward: () => true, err: new Error('env fail'),
  });
  expect(releaseConfirmedSession).toHaveBeenCalledOnce();

  // Unexpected upgrade or G4 returned by provider must be rejected and NEVER auto-released
  const g4Session: ComputeSession = { ...fallbackSession, id: 'vm-g4', name: 'vm-g4', hardware: 'G4', endpoint: 'ep-g4' };
  const badProvider = { ...provider, acquire: vi.fn(async () => g4Session), getOverview: async () => ({ ...overview, sessions: [g4Session] }) } as unknown as ComputeProvider;
  await expect(acquireForDeploy(ctx, badProvider, 'fixture', req, ctrl, {}, () => {}, overview as never, 'idem-fb-2', () => false))
    .rejects.toThrow(/无法确认算力会话身份/);
  expect(releaseConfirmedSession).toHaveBeenCalledOnce();
});

it('allows ?download=true with allowQuery while blocking shell metachars, and inspects diffusion_models sources + residual .part files accurately', async () => {
  expect(validateHttpsRepoUrl('https://huggingface.co/org/repo/resolve/main/a.safetensors?download=true', { allowQuery: true }))
    .toBe('https://huggingface.co/org/repo/resolve/main/a.safetensors?download=true');
  expect(validateHttpsRepoUrl('https://civitai.com/api/download/models/123?type=Model&fileId=456', { allowQuery: true }))
    .toBe('https://civitai.com/api/download/models/123?type=Model&fileId=456');
  expect(() => validateHttpsRepoUrl('https://huggingface.co/org/repo/resolve/main/a.safetensors?download=true')).toThrow();
  expect(() => validateHttpsRepoUrl('https://huggingface.co/org/repo/resolve/main/a.safetensors?x=1;id', { allowQuery: true })).toThrow();
  expect(() => validateHttpsRepoUrl('https://huggingface.co/org/repo/resolve/main/a.safetensors#frag', { allowQuery: true })).toThrow();

  const root = localDir();
  try {
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    fs.writeFileSync(path.join(wf, 't.json'), JSON.stringify({ prompt: { '1': { class_type: 'UNETLoader', inputs: { unet_name: 'krea.safetensors' } } } }));
    const mkFav = (id: string, name: string): StorageFavorite => ({
      id, name, identity: digest, category: 'base_model',
      asset: { sourceType: 'huggingface', repoOrUrl: 'org/' + id, revision: 'main', filename: 'krea.safetensors', role: 'transformer', targetSubdir: '', requiresAuth: false },
    });
    const twoSources = [mkFav('src-a', 'Source A'), mkFav('src-b', 'Source B')];
    const ctx = {
      dataDir: root, settings: { get: (_: string, d: unknown) => d }, events: { emit: vi.fn() },
      registry: { getStorageProvider: () => ({ listModelSources: async () => twoSources }) },
    } as unknown as PluginContext;
    const ambig = await inspectWorkflows(ctx, '', wf, ['t.json'], [], {}, signal);
    expect(ambig.models[0]?.candidates?.map((c) => c.id)).toEqual(['src-a', 'src-b']);
    const chosen = await inspectWorkflows(ctx, '', wf, ['t.json'], [], {}, signal, { 'diffusion_models/krea.safetensors': 'src-b' });
    expect(chosen.models[0]).toMatchObject({ state: 'source', sourceId: 'src-b' });

    const py = [
      'import json,os,sys', 'from pathlib import Path',
      'work=Path(sys.argv[1]).resolve()', 'results=[]', 'def finish(v): results.append(v)',
      "args={'inventory': True}",
      "models=work/'ComfyUI/models/clip'", "models.mkdir(parents=True)",
      "(models/'ready.safetensors').write_bytes(b'1234')",
      "(models/'unfinished.safetensors.part').write_bytes(b'12345')",
      "parts=work/'.stelaxis/parts/abc'", "parts.mkdir(parents=True)",
      "(parts/'0.part').write_bytes(b'123456')",
      inspectPython
        .replace("Path('/content/ComfyUI')", "work/'ComfyUI'")
        .replace("shutil.disk_usage('/content').free", '1024')
        .replace("Path('/content/.stelaxis/parts')", "work/'.stelaxis/parts'")
        .replace("stats=local('system_stats')", 'stats={}'),
      'print(json.dumps(results[-1]))',
    ].join('\n');
    const r = spawnSync('python', ['-I', '-B', '-X', 'utf8', '-', root], { input: py, encoding: 'utf8', windowsHide: true });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim()) as { files: string[]; partialBytes: number };
    expect(out.files).toEqual(['clip/ready.safetensors']);
    expect(out.partialBytes).toBe(11);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
