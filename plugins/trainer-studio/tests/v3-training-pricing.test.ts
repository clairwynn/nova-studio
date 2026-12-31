import { describe, expect, it, vi } from 'vitest';
import {createRequire} from 'node:module';
import React from 'react';
import type { ComputeOverview, ComputeSession, GpuTier, PluginContext } from '@stelaxis/plugin-sdk';
import { allocate, inspectTarget } from '../src/v3/compute.js';
import { hardwareStatus } from '../src/v3/catalog.js';
import { approved, nativeId, prepare } from '../src/v3/prepare.js';
import { fromRequest } from '../src/v3/submission.js';
import { HardwareStep, type DeviceState } from '../src/workbench/HardwareStep.js';
import { LaunchStep } from '../src/workbench/LaunchStep.js';
import type { Form } from '../src/workbench/state.js';
import type { Preflight } from '../src/workbench/usePreflight.js';

vi.mock('../src/preflightDisk.js', () => ({ checkLocalDiskPreflight: () => ({ ok:true, severity:'ok', detail:'fixture' }) }));
vi.mock('../src/v3/inputs.js', () => ({
  checkOverrides: () => {},
  datasetsFor: async () => [{id:'dataset',count:12,bytes:120,repeats:1,missing:0,isReg:false}],
}));

const providerId = 'offline.provider', accountId = 'fixture';
const session: ComputeSession = {
  id:'session',name:'session',endpoint:'ep1',hardware:'L4',providerId,accountId,
  status:'running',startedAt:'2026-01-01T00:00:00Z',reused:false,estimatedRateCuPerHour:2.4,
};
const payload = {
  hardware:'L4', providerId, expectedAccountId:accountId, engineId:nativeId, minBalanceCu:5,
  extraConfig:{stelaxisV3:{},stelaxisProofId:'fixture-proof'},
};
const signal = new AbortController().signal;

function fixture(mixedPrecision='fp16') {
  const account = {id:accountId,active:true,label:'Local',balanceCu:20};
  const snapshot: ComputeOverview = {
    providerId,connected:true,canMutate:true,sessionsFresh:true,activeAccountId:accountId,
    accounts:[account],sessions:[],forwards:[],
  };
  const acquire = vi.fn(async () => ({...session}));
  const provider = {
    id:providerId, supportsAccountBoundAcquire:true, acquire, packAndUploadDir:vi.fn(),
    getReferenceRateCuPerHour:vi.fn((tier:GpuTier):number|null => tier==='L4'?1.54:null),
    getOverview:async()=>snapshot,
  };
  const estimate = {estimatedSeconds:1800 as number|null,estimatedGb:12};
  const engine = {
    prepareTraining:()=>({
      mode:'engine',modelPackId:'fixture-pack',datasets:[{id:'dataset'}],batchSize:2,risks:[],estimate,
      config:{mode:'engine',runtime:{mixedPrecision}},
    }),
    parseTelemetryLine:vi.fn(),buildControlCommandScript:vi.fn(),
    verifiedModel:async()=>({
      modelPackId:'fixture-pack',family:'anima',variant:'base',derivative:'original',files:[{relative:'fixture',bytes:1}],
    }),
  };
  const ctx = {
    registry:{getComputeProvider:()=>provider,getStorageProvider:()=>undefined,getTrainingEngine:()=>engine},
    runs:{getSessionLockOwner:()=>null,acquireGlobalGrabLock:()=>({dispose:vi.fn()}),
      acquireSessionLock:()=>({dispose:vi.fn()}),getRun:()=>({title:'offline'}),updateRun:vi.fn()},
  } as unknown as PluginContext;
  const preflight = () => prepare(ctx,payload,'fixture',signal);
  return {ctx,account,provider,estimate,snapshot,preflight};
}

describe('training prices, confirmed owner and available CU',()=>{
  it('keeps unknown hardware visible but unavailable for reuse',async()=>{
    const h=fixture();
    h.snapshot.sessions=[{...session,hardware:'unknown-device'},{...session,id:'tpu',hardware:'V5E1'}];
    const info=await hardwareStatus(h.ctx,{providerId},signal);
    expect(info.sessions).toHaveLength(2);
    expect(info.sessions.every(s=>s.blocked&&s.blockedReason?.includes('不支持此硬件'))).toBe(true);
    expect(info.sessions[0]?.hardware).toBe('unknown-device');
    expect(h.provider.acquire).not.toHaveBeenCalled();
  });

  it('blocks incompatible T4 allocations from the effective plan even with a stale or missing raw precision',async()=>{
    const h=fixture('bf16');
    for(const choice of [{hardware:'T4'},{hardware:'L4',fallbackTiers:['T4']},
      {hardware:'A100',fallbackTiers:['L4','T4']}]) {
      const request={...payload,...choice};
      expect(()=>fromRequest(h.ctx,request)).toThrow('T4 不支持原生 BF16');
      await expect(prepare(h.ctx,request,'fixture',signal)).rejects.toThrow('T4 不支持原生 BF16');
    }
    const clean=await prepare(h.ctx,{...payload,hardware:'A100',fallbackTiers:['L4']},'fixture',signal);
    expect(clean.target.fallbackTiers).toEqual(['L4']);
    expect(clean.plan.config.runtime).toEqual({mixedPrecision:'bf16'});
    expect(h.provider.acquire).not.toHaveBeenCalled();
  });

  it('requires fresh confirmation for an under-sized fallback, without changing FP16',async()=>{
    const h=fixture('fp16');
    h.estimate.estimatedGb=20;
    const clean=await h.preflight();
    const alternate=await prepare(h.ctx,{...payload,fallbackTiers:['T4']},'fixture',signal);
    expect(alternate.target.fallbackTiers).toEqual(['T4']);
    expect(alternate.plan.config.runtime).toEqual({mixedPrecision:'fp16'});
    expect(alternate.report.risks).toContainEqual({field:'hardware',code:'VRAM',fact:expect.stringContaining('备选 T4')});
    expect(alternate.report.checks.find(item=>item.id==='vram')?.severity).toBe('warning');
    expect(()=>approved(alternate,{acceptedRiskId:clean.report.riskId})).toThrow('风险项');
    expect(()=>approved(alternate,{acceptedRiskId:alternate.report.riskId})).not.toThrow();
    expect(h.provider.acquire).not.toHaveBeenCalled();
  });

  it('passes an inspected zero explicitly rather than inheriting another default during acquire', async()=>{
    const h=fixture();
    Object.assign(h.provider,{defaultMinVramMib:0});
    const job=await h.preflight();
    expect(job.target.inheritedMinVramMib).toBe(0);
    await allocate(h.ctx,'job',job.target,signal);
    expect(h.provider.acquire).toHaveBeenCalledWith(expect.objectContaining({minVramMib:0}),expect.any(Function),signal);
  });

  it('shows the source and amount on the actual hardware and launch steps',async()=>{
    const web = createRequire(new URL('../../../apps/web/package.json',import.meta.url));
    const { renderToStaticMarkup } = web('react-dom/server') as { renderToStaticMarkup(element:React.ReactElement):string };
    const h=fixture();
    const form={
      host:{},mode:'engine',catalog:{providers:[{id:providerId,tiers:['L4']}],packs:[],albums:[],storage:true,workflow:false},
      sheet:{config:{jobName:'fixture',datasets:[],steps:50},settings:{providerId,hardware:'L4',minVramMib:0,smoke:false}},
      options:vi.fn(),
    } as unknown as Form;
    const info=await hardwareStatus(h.ctx,{providerId},signal);
    const device={info,busy:false,refresh:vi.fn()} as unknown as DeviceState;
    const job=await h.preflight();
    const gate={result:{report:job.report},busy:false,refresh:vi.fn()} as unknown as Preflight;
    const hardware=renderToStaticMarkup(React.createElement(HardwareStep,{form,device}));
    const launch=renderToStaticMarkup(React.createElement(LaunchStep,{form,device,gate,jump:vi.fn()}));
    expect(hardware).toContain('参考 1.54 CU/h');
    expect(launch).toContain('预计花费（参考价）');
    expect(launch).toContain('0.77 CU');
    expect(launch).toContain('参考单价');
  });

  it('quotes new hardware with no sessions and carries the checked spend to a bound allocation',async()=>{
    const h=fixture();
    const hardware=await hardwareStatus(h.ctx,{providerId},signal);
    expect(hardware.rates).toEqual({L4:1.54});
    expect(hardware.rateSources).toEqual({L4:'reference'});
    const job=await h.preflight();
    expect(job.report).toMatchObject({estimatedCu:0.77,rateCuPerHour:1.54,rateSource:'reference'});
    await allocate(h.ctx,'job',job.target,signal);
    expect(h.provider.acquire).toHaveBeenCalledWith(expect.objectContaining({
      expectedAccountId:accountId, hardware:'L4', estimatedCu:0.77, minBalanceCu:5,
    }),expect.any(Function),signal);
  });

  it('prefers the selected live session and never prices from a different owner, provider or tier',async()=>{
    const h=fixture();
    h.snapshot.sessions=[session,{...session,id:'other',name:'other',endpoint:'ep2',estimatedRateCuPerHour:3},
      {...session,accountId:'wrong',estimatedRateCuPerHour:60},{...session,providerId:'other',estimatedRateCuPerHour:70},
      {...session,hardware:'T4',estimatedRateCuPerHour:80},{...session,unmanaged:true,id:'unmanaged',estimatedRateCuPerHour:90}];
    expect((await h.preflight()).report).toMatchObject({estimatedCu:1.5,rateSource:'session'});
    h.snapshot.sessions = h.snapshot.sessions.slice(0,2);
    const reused = await inspectTarget(h.ctx,{...payload,reuseSession:'session'},signal);
    expect(reused).toMatchObject({rate:2.4,rateSource:'session'});
    expect((await hardwareStatus(h.ctx,{providerId},signal)).sessions[0]).toMatchObject({rate:2.4,rateSource:'session'});
    h.snapshot.sessions=[{...session,estimatedRateSource:'reference'}];
    expect((await h.preflight()).report.rateSource).toBe('reference');
  });

  it('does not invent an estimate without duration or a valid provider rate',async()=>{
    const h=fixture();
    h.estimate.estimatedSeconds=null;
    expect((await h.preflight()).report.estimatedCu).toBeNull();
    h.estimate.estimatedSeconds=1800;
    for(const price of [null,0,Number.NaN,Infinity,-4]){
      h.provider.getReferenceRateCuPerHour.mockReturnValue(price);
      expect((await h.preflight()).report.estimatedCu).toBeNull();
    }
    h.provider.getReferenceRateCuPerHour.mockImplementation(()=>{throw new Error('unavailable');});
    expect((await h.preflight()).report.estimatedCu).toBeNull();
    Reflect.deleteProperty(h.provider,'getReferenceRateCuPerHour');
    expect((await hardwareStatus(h.ctx,{providerId},signal)).rates).toEqual({});
    expect((await h.preflight()).report.estimatedCu).toBeNull();
  });

  it('admits the exact free amount and refuses a lower balance before any allocation',async()=>{
    const h=fixture();
    h.account.balanceCu=5.77;
    expect((await h.preflight()).report.estimatedCu).toBeCloseTo(0.77);
    h.account.balanceCu=5.76;
    await expect(h.preflight()).rejects.toThrow(/预计消耗/);
    h.account.balanceCu=5;
    await expect(h.preflight()).rejects.toThrow(/下限/);
    expect(h.provider.acquire).not.toHaveBeenCalled();
  });
});
