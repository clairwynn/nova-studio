import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { expect, it, vi } from 'vitest';
import type { TrainTelemetryEventV3, VerifiedHandoff } from '@stelaxis/plugin-sdk';
import { retireOld, retireProgram } from '../src/v3/retention.js';
import { verifyProbe } from '../src/v3/launch.js';
import type { Watch } from '../src/v3/observe.js';

const hash = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
function tensor(n: number) {
  const str = JSON.stringify({ 'net.weight': { dtype:'F32', shape:[1], data_offsets:[0,4] } });
  const json = Buffer.from(str.padEnd(Math.ceil(str.length / 8) * 8));
  const h = Buffer.alloc(8);
  h.writeBigUInt64LE(BigInt(json.length));
  return Buffer.concat([h, json, Buffer.from([n,0,0,0])]);
}

it('retires only exact replicated periodic files, never changed, pinned, lone, manual or current copies', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'sx-keep-'));
  const remote = '/content/runs/sample-1/output', output = path.join(root, 'remote');
  fs.mkdirSync(output);
  const pinned = new Set<string>();
  let step = 0;
  const exec = vi.fn(async (_s: unknown, script: string) => {
    expect(script).toContain(retireProgram);
    const item = JSON.parse(Buffer.from(script.split(' ')[4]!, 'base64').toString('utf8'));
    expect(item.root).toBe(remote);
    const arg = Buffer.from(JSON.stringify({ ...item, root: output })).toString('base64');
    try {
      const stdout = execFileSync('python', ['-I','-B','-X','utf8','-c',retireProgram,arg],
        { encoding:'utf8', windowsHide:true, stdio:['ignore','pipe','pipe'] });
      return { ok:true, exitCode:0, stdout };
    } catch { return { ok:false, exitCode:1, stdout:'' }; }
  });
  const w = { ctrl:{abort:new AbortController()}, id:'sample', provider:{exec}, session:{providerId:'fake',id:'own'},
    remote: { remoteRunDir:'/content/runs/sample-1', remoteOutputDir:remote },
    ctx: { registry:{ listResourceRefs:async (_:string, p:string) => pinned.has(p) ? [p] : [] },
      runs:{ getSessionLockOwner:()=>({ownerRunId:'sample'}), getRun:()=>({
        config:{extraConfig:{stelaxisV3:{saving:{maxSavesToKeep:1}}}}, metrics:{verifiedHandoff:{step}},
        status:'running',remoteRunDir:'/content/runs/sample-1',
      }) } },
  } as unknown as Watch;
  async function save(n:number, manual=false) {
    step = n;
    const name = 'tiny_step' + n + '_abcdef12345678.safetensors';
    const folder = 'state_step_' + n + '_abcdef12345678';
    const local = path.join(root, String(n));
    const dirs = [path.join(local, 'state'), path.join(output,'state',folder)];
    const weight = tensor(n), values = { 'state.json':Buffer.from('{}'), 'training.safetensors':tensor(22) };
    const reason = manual ? 'manual' : 'periodic';
    const manifest = JSON.stringify({ schemaVersion:3, step:n, reason, binding:hash('fixture'),
      files:Object.fromEntries(Object.entries(values).map(([k,b])=>[k,{size:b.length,sha256:hash(b)}])),
      checkpoint:{name,sha256:hash(weight)} });
    for (const dir of dirs) {
      fs.mkdirSync(dir,{recursive:true});
      for (const [k, b] of Object.entries(values)) fs.writeFileSync(path.join(dir,k),b);
      fs.writeFileSync(path.join(dir,'state_manifest.json'),manifest);
    }
    for (const dir of [local,output]) fs.writeFileSync(path.join(dir,name),weight);
    const data: VerifiedHandoff = {step:n,weights:{path:path.join(local,name),size:weight.length,sha256:hash(weight)},
      state:{path:dirs[0]!,manifestSha256:hash(manifest)}};
    const ev: TrainTelemetryEventV3 = { step:n,saveReason:reason,checkpointPath:remote+'/'+name,statePath:remote+'/state/'+folder };
    await retireOld(w,ev,data);
    return { local:data.weights.path, file:path.join(output,name), dir:dirs[1]! };
  }
  try {
    const a = await save(1), b = await save(2);
    expect(fs.existsSync(a.file)).toBe(false);
    expect(fs.existsSync(a.dir)).toBe(false);
    expect(fs.existsSync(a.local)).toBe(true);
    fs.writeFileSync(b.local,'damaged');
    const c = await save(3);
    expect(fs.existsSync(b.file)).toBe(true);
    pinned.add(c.local);
    const d = await save(4,true);
    const e = await save(5);
    expect(exec).toHaveBeenCalledTimes(1);
    fs.writeFileSync(path.join(e.dir,'state.json'),'modified');
    const f = await save(6);
    for (const item of [b,c,d,e,f]) expect(fs.existsSync(item.file)).toBe(true);
    expect(exec).toHaveBeenCalledTimes(2);
  } finally {
    if (path.dirname(fs.realpathSync.native(root))===fs.realpathSync.native(os.tmpdir()) && path.basename(root).startsWith('sx-keep-')) {
      fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
    }
  }
},30000);

it('requires a real optimizer update, isolated outputs and a matching probe, separates CPU from CUDA',()=>{
  const opts={id:'r',probeId:'p',cpu:true,output:'/content/runs/r/output',accumulation:2};
  const data={version:1,kind:'one_step_train',status:'ok',engine:'stelaxis.training-engine',runId:'r',probeId:'p',
    cuda:false,executedSteps:1,startStep:0,endStep:1,totalSteps:1,forwardSteps:2,backwardSteps:2,optimizerSteps:1,
    gradNorm:0.01,maxUpdateRatio:0.001,loss:0.2,stepDurationSec:1.25,stepEvidenceSource:'pytorch_hooks',savedCheckpoints:0,
    isolatedOutputDir:'stelaxis-probe-abc'};
  const result=(patch:Record<string,unknown>={})=>({ok:true,exitCode:0,stderr:'',
    stdout:'__STELAXIS_SMOKE_RESULT__ '+JSON.stringify({...data,...patch})});
  expect(verifyProbe(result(),opts)).toEqual({seconds:1.25,peakGb:null});
  expect(verifyProbe(result({cuda:true,peakVramSource:'cuda_max_memory',peakVramGb:2}),{...opts,cpu:false})).toEqual({seconds:1.25,peakGb:2});
  for(const patch of [{cuda:true},{maxUpdateRatio:0},{probeId:'other'},{gradNorm:0},{forwardSteps:1},{backwardSteps:0},
      {optimizerSteps:0},{savedCheckpoints:1},{isolatedOutputDir:opts.output},{stepEvidenceSource:'controlled_script'}]){
    expect(()=>verifyProbe(result(patch),opts)).toThrow();
  }
  expect(()=>verifyProbe(result(),{...opts,cpu:false})).toThrow();
  const one = {forwardSteps:1,backwardSteps:1,startMicro:0,endMicro:1,batchesPerEpoch:1};
  const epoch = {...opts,accumulation:4,epochs:1,expectedStartStep:0};
  expect(verifyProbe(result(one),epoch).seconds).toBe(1.25);
  const last = {...one,batchesPerEpoch:5,startMicro:4,endMicro:5,startStep:1,endStep:2,totalSteps:2};
  const resume = {...epoch,expectedStartStep:1};
  expect(verifyProbe(result(last),resume).seconds).toBe(1.25);
  expect(verifyProbe(result({...last,cuda:true,peakVramSource:'cuda_max_memory',peakVramGb:2}),
    {...resume,cpu:false}).peakGb).toBe(2);
  for(const change of [{endMicro:4},{startMicro:5},{batchesPerEpoch:6},{batchesPerEpoch:undefined},
    {optimizerSteps:2},{forwardSteps:0},{backwardSteps:2},{startMicro:3},{batchesPerEpoch:0.5}]){
    expect(()=>verifyProbe(result({...last,...change}),resume)).toThrow();
  }
  expect(()=>verifyProbe(result(last),epoch)).toThrow();
  expect(()=>verifyProbe(result(last),{...resume,expectedStartStep:2})).toThrow();
  expect(()=>verifyProbe(result({startStep:7,endStep:8,totalSteps:8}),{...opts,expectedStartStep:6})).toThrow();
  expect(verifyProbe(result({startStep:7,endStep:8,totalSteps:8}),{...opts,expectedStartStep:7}).seconds).toBe(1.25);
  expect(()=>verifyProbe(result(last),{...resume,epochs:2})).toThrow();
  expect(()=>verifyProbe(result(one),{...epoch,epochs:undefined})).toThrow();
});
