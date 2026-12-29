import { profiles as testProfiles } from '../src/settings.js';
import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import type { DatasetMedia, PluginContext, StelaxisEvent } from '@stelaxis/plugin-sdk';
import { tagJobs } from '../src/job.js';
import { endpoint } from '../src/settings.js';
import { publicAddress } from '../src/transport.js';

function notify(){
  let resolve!:()=>void;
  const promise=new Promise<void>(done=>{resolve=done;});
  return {promise,resolve};
}
const cleanup:(()=>void|Promise<void>)[]=[];
afterEach(async()=>{for(const cb of cleanup.splice(0).reverse())await cb();});
async function host(cb:RequestListener){
  const srv=createServer(cb);
  srv.listen(0,'127.0.0.1');
  await once(srv,'listening');
  cleanup.push(()=>{srv.closeAllConnections();srv.close();});
  const addr=srv.address();
  if(!addr||typeof addr==='string')throw new Error('port');
  return 'http://127.0.0.1:'+addr.port+'/v1';
}
const request={backendId:'ollama',mode:'tags',scope:'all',datasetId:'set',overwriteMode:'skip',triggerPrefix:'iris'};
function rig(baseUrl:string){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'sx-tag-'));
  cleanup.push(()=>fs.rmSync(dataDir,{force:true,recursive:true}));
  const db=new Map<string,unknown>(),events:StelaxisEvent[]=[];
  const rows=['one','two','three'].map((key,i)=>({
    filename:key,captionStatus:i?'missing':'ok',caption:i?'':'kept',revision:'r'+i,captionEditable:true,kind:'image'
  } as DatasetMedia));
  const writes:string[][]=[];
  const media={
    listMedia:async()=>rows,readMedia:async()=>({bytes:Buffer.from('pixels'),mime:'image/png'}),
    saveCaption:async(_id:string,key:string,text:string,revision:string)=>{
      if(rows.find(x=>x.filename===key)?.revision!==revision)throw new Error('标注已更改');
      writes.push([key,text]);
    },
  };
  const done=notify();
  const ctx={
    dataDir,subscriptions:[],registry:{getDatasetProvider:()=>media},
    settings:{get:(k:string,d:unknown)=>db.get(k)??d,set:(k:string,v:unknown,opts:{secret?:boolean})=>{
      expect(opts?.secret).toBe(true);db.set(k,JSON.parse(JSON.stringify(v)));
    }},
    events:{emit:(e:StelaxisEvent)=>{
      events.push(e);
      if(e.type==='dataset.tagger.progress'&&e.stage!=='running')done.resolve();
    }},
  } as unknown as PluginContext;
  const jobs=tagJobs(ctx);
  const dispose=()=>ctx.subscriptions[0]!.dispose();
  cleanup.push(dispose);
  const profile={backendId:'ollama',baseUrl,model:'synthetic',exclude:['bad tag']};
  jobs.config.save(profile);
  return {db,rows,events,writes,done:done.promise,jobs,profile,dispose};
}
const reply=(text:string)=>JSON.stringify({choices:[{message:{content:text}}]});

it('seals keys, never echoes them and clears credentials on changed destination',async()=>{
  const {jobs,db,profile}=rig('http://localhost:9000/v1');
  const secret='test'+Math.random();
  const saved=jobs.config.save({...profile,apiKey:secret});
  expect(saved.hasApiKey).toBe(true);
  expect(JSON.stringify([saved,...db.values()])).not.toContain(secret);
  expect(jobs.config.resolve('ollama').apiKey===secret).toBe(true);
  jobs.config.save({...profile,apiKey:'__REDACTED__'});
  expect(jobs.config.resolve('ollama').apiKey===secret).toBe(true);
  jobs.config.save({...profile,baseUrl:'http://localhost:9001/v1'});
  expect(jobs.config.resolve('ollama').apiKey).toBeUndefined();
  jobs.config.save({...profile,backendId:'api',baseUrl:'https://model.example/v1'});
  await expect(jobs.start({...request,backendId:'api'})).rejects.toThrow('确认');
});

it('restricts local services to loopback and remote services to public HTTPS',()=>{
  for(const u of ['http://x.example','https://127.0.0.1','https://a:b@x.example','https://x.example/v?token=x'])
    expect(()=>endpoint('api',u)).toThrow();
  expect(()=>endpoint('vllm','https://model.example')).toThrow();
  for(const addr of ['127.0.0.1','::1','::ffff:127.0.0.1','10.0.0.3','169.254.1.3','fd04::1','2002:7f00:1::1'])
    expect(publicAddress(addr)).toBe(false);
  expect(publicAddress('1.1.1.1')).toBe(true);
});

it('skips existing captions, filters tags, and reports late edits without overwriting',async()=>{
  const base=await host((req,res)=>{
    expect(req.url).toBe('/v1/chat/completions');
    rows[2]!.revision='changed';
    res.end(reply('Blue hair, bad_tag, blue_hair, dress'));
  });
  const {rows,jobs,done,writes}=rig(base);
  const {jobId}=await jobs.start(request);
  await done;
  expect(writes).toEqual([['two','iris, blue_hair, dress']]);
  expect(jobs.get(jobId)).toMatchObject({stage:'completed',done:2,total:2,failures:[{file:'three',reason:'标注已更改'}]});
});

it.each(['cancel','disable'])('aborts an in-flight response on %s with no unwritten files touched',async mode=>{
  const hit=notify();
  let number=0;
  const base=await host((_req,res)=>{if(!number++)res.end(reply('cat'));else hit.resolve();});
  const {jobs,writes,events,dispose}=rig(base);
  const {jobId}=await jobs.start(request);
  await hit.promise;
  await expect(jobs.start(request)).rejects.toThrow('已有');
  if(mode==='cancel')expect(await jobs.cancel(jobId)).toBe(true);else await dispose();
  expect(await jobs.cancel(jobId)).toBe(false);
  expect(writes).toEqual([['two','iris, cat']]);
  expect(events.at(-1)).toMatchObject({jobId,stage:'cancelled',done:1,total:2});
});

it('does not follow redirects, return echoed credentials or mutate text during rewrite',async()=>{
  const sample='fixture'+String(Math.random());
  let n=0;
  const base=await host((_req,res)=>{
    n++;
    if(n===1)res.writeHead(307,{location:'http://127.0.0.1:1'});
    res.end(reply(n===2?sample:'云间星光'));
  });
  const {jobs,profile,writes}=rig(base);
  jobs.config.save({...profile,apiKey:sample});
  const payload={backendId:'ollama',text:'白云上的星光',maxLength:3};
  await expect(jobs.rewrite(payload)).rejects.toThrow('307');
  await expect(jobs.rewrite(payload)).rejects.toThrow('接口响应异常');
  await expect(jobs.rewrite(payload)).resolves.toEqual({text:'云间'});
  expect(writes).toEqual([]);
});

it('recovers a damaged profile without touching valid backends',()=>{
  const values=new Map<string,unknown>([['profile-wd14',{backendId:'bogus',threshold:null}]]);
  const ctx={settings:{get:(key:string,fallback?:unknown)=>values.get(key)??fallback,
    set:(key:string,value:unknown)=>{values.set(key,value);}}} as unknown as PluginContext;
  const config=testProfiles(ctx);
  expect(config.show('wd14')).toMatchObject({backendId:'wd14',threshold:0.35});
  expect(config.list().find(b=>b.id==='wd14')).toMatchObject({ready:false});
  expect(config.save({backendId:'wd14',threshold:0.63})).toMatchObject({threshold:0.63,hasApiKey:false});
});
