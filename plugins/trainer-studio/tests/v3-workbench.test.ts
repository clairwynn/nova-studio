import { expect,it } from 'vitest';
import type { RunRecord } from '@stelaxis/plugin-sdk';
import { dataIssue } from '../src/workbench/DatasetStep.js';
import { hardwareIssue } from '../src/workbench/HardwareStep.js';
import { requestFor } from '../src/workbench/request.js';
import { localImages } from '../src/workbench/Samples.js';
import { readOnly, type Form, type Host, type Hardware } from '../src/workbench/state.js';
import { presetSheet } from '../src/workbench/Presets.js';
import { snapshotLogs } from '../src/workbench/RunLogs.js';

function live(){
  const form={
    mode:'engine',catalog:{providers:[{id:'test',mount:true,tiers:['L4','G4']}],
      storage:false,drive:false,workflow:false,albums:[{id:'one',provider:'fixture',images:2}]},
    sheet:{config:{schemaVersion:3,mode:'engine',modelPackId:'anima',steps:10,datasets:[{id:'one',isReg:false}],
      optimizer:{lr:1e-4},network:{linearDim:16},modelOverridePath:'a',initWeightsPath:'x'},
      settings:{hardware:'G4',providerId:'test',autoStopOnFinish:true,useDrive:true,cache:true,mirror:true,prepareEnv:false,
        autoRelayOnDisconnect:true,datasetProviderId:'fixture',evidence:{proofId:'proof'},initSha256:'hash'}},
  } as unknown as Form;
  const info:Hardware={usable:true,balance:10,stale:false,sessions:[],accountId:'account'};
  const device={info,busy:false,error:'',refresh:()=>undefined};
  return {form,info,device};
}

it('suppresses unavailable storage, paid account switching and stop options in protected or reused runs',()=>{
  const {form,device,info}=live();
  const cfg=form.sheet.config;
  expect(requestFor(form,device,cfg)).toMatchObject({cache:false,mirror:false,useDrive:false,
    autoRelayOnDisconnect:false,autoStopOnFinish:false,expectedAccountId:'account'});
  const s=form.sheet.settings;
  s.hardware='L4';
  expect(requestFor(form,device,cfg).autoStopOnFinish).toBe(true);
  expect(requestFor(form,device,cfg,'paused').autoStopOnFinish).toBe(false);
  s.reuseSession='s';
  info.sessions.push({id:'s',hardware:'L4',name:'active',blocked:true});
  expect(hardwareIssue(form,device)).toContain('占用');
  expect(requestFor(form,device,cfg).autoStopOnFinish).toBe(false);
});
it('retains zero distinct from stale or unknown and requires a valid primary data source',()=>{
  const {form,info,device}=live();
  expect(dataIssue(form)).toBe('');
  expect(hardwareIssue(form,device)).toBe('');
  info.balance=0;expect(hardwareIssue(form,device)).toContain('零');
  info.balance=null;expect(hardwareIssue(form,device)).toContain('未知');
  info.stale=true;expect(hardwareIssue(form,device)).toContain('过期');
  form.catalog.albums[0]!.broken=true;expect(dataIssue(form)).toContain('源路径');
  form.sheet.config.datasets=[{localPath:'folder',isReg:true}];
  expect(dataIssue(form)).toContain('主数据');
  form.sheet.config.datasets=[{localPath:'folder'}];
  expect(dataIssue(form)).toBe('');
});
it('invalidates model evidence and initialization only when their own identity is changed',()=>{
  const {form}=live(), sheet=form.sheet;
  const modified=presetSheet(sheet,{ok:true,config:{...sheet.config,steps:22}},form);
  expect(modified.settings.evidence?.proofId).toBe('proof');
  expect(modified.settings.initSha256).toBe('hash');
  const switched=presetSheet(sheet,{ok:true,config:{...sheet.config,modelPackId:'krea2'}},form);
  expect(switched.settings.evidence).toBeUndefined();
  expect(switched.settings.initSha256).toBeUndefined();
  expect(sheet.settings.initSha256).toBe('hash');
});
it('isolates preview URLs by run and refuses external or retired history images',()=>{
  const prefix='/api/plugins/stelaxis.trainer-studio/runs/r1/samples/';
  const run={id:'r1',metrics:{samples:['a.png','%2e%2e/x.png','deep/b.png','b.jpg?extra','file.html'].map(
    localPreviewPath=>({localPreviewPath:prefix+localPreviewPath}))}} as unknown as RunRecord;
  const host={apiBase:'http://127.0.0.1:8675'} as Host;
  expect(localImages(run,host).map(i=>i.url)).toEqual([host.apiBase+prefix+'a.png']);
  expect(localImages({...run,id:'r2'},host)).toEqual([]);
  expect(localImages({...run,legacyReadOnly:true},host)).toEqual([]);
  expect(readOnly({...run,engineId:'nova.engine-headless-lora',legacyReadOnly:true})).toBe(true);
});
it('reads all retained logs in pages up to the original watermark without mixing other runs',async()=>{
  const run={id:'job',legacyReadOnly:true} as RunRecord;
  const payload=Array.from({length:2012},(_,n)=>({runId:'job',seq:n+1,createdAt:1000+n,level:'info',message:'entry '+(n+1)}));
  const host={fetchJson:async(p:string)=>{
    expect(p).toContain('/api/core/legacy/runs/job/logs?');
    const query=new URLSearchParams(p.split('?')[1]);
    if(query.has('tail'))return {logs:[payload[2003]]};
    const n=Number(query.get('sinceSeq'));
    return {logs:payload.slice(n,n+Number(query.get('limit')))};
  }} as unknown as Host;
  const report=await snapshotLogs(host,run,new AbortController().signal);
  expect(report.split('\r\n')).toHaveLength(2004);
  expect(report).toContain('entry 2004');
  expect(report).not.toContain('entry 2005');
});
