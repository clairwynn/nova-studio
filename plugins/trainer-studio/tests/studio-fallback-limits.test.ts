import { expect, it, vi } from 'vitest';
import type { GpuTier, PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import { hardwareStatus, workbenchCatalog } from '../src/v3/catalog.js';
import { allocate, inspectTarget, parseFallbacks } from '../src/v3/compute.js';
import { fromRequest } from '../src/v3/submission.js';
import { canToggleFallback, fallbackChoices } from '../src/workbench/fallbackChoices.js';
import { hardwareIssue } from '../src/workbench/HardwareStep.js';
import { requestFor } from '../src/workbench/request.js';
import { restoreSheet } from '../src/workbench/restore.js';
import { engineId, startSettings, type Catalog, type Form, type Host } from '../src/workbench/state.js';

const signal = new AbortController().signal;
function localProvider() {
  const acquire = vi.fn();
  const provider = {
    id:'offline', displayName:'Test', supportsAccountBoundAcquire:true, packAndUploadDir:vi.fn(), acquire,
    defaultMinVramMib:0,
    largerTierVramMib:{A100:81_920},
    getReferenceRateCuPerHour:(tier:GpuTier,_high:boolean,mib?:number)=>
      tier==='A100'?((mib??0)>60_000?13.1:9.59):null,
    fallbackVramMib:{A100:40_000, L4:22_500, T4:15_000, G4:96_000, CPU:-1, V5E1:1024, other:'omit'},
    getOverview:async()=>({ connected:true, canMutate:true, sessionsFresh:true, activeAccountId:'a',
      accounts:[{id:'a',active:true,balanceCu:10}], sessions:[], forwards:[] }),
  };
  const ctx = {registry:{
    listComputeProviders:()=>[provider], getComputeProvider:()=>provider,
    listWorkflowPorts:()=>[], listDatasetProviders:()=>[], getStorageProvider:()=>null,
    getTrainingEngine:()=>({prepareTraining:()=>({mode:'script',datasets:[]}),
      parseTelemetryLine:vi.fn(), buildControlCommandScript:vi.fn()}),
  }} as unknown as PluginContext;
  return {ctx, acquire, provider};
}

it('only appends new selections below the last checked tier while allowing removal', () => {
  expect(canToggleFallback('L4',[])).toBe(true);
  expect(canToggleFallback('A100',['L4'])).toBe(false);
  expect(canToggleFallback('L4',['A100','T4'])).toBe(false);
  expect(canToggleFallback('A100',['A100','T4'])).toBe(true);
  expect(canToggleFallback('T4',['L4'])).toBe(true);
});

it('keeps T4 out of a BF16 replay and request without filtering user scripts or FP16', async () => {
  const {ctx,acquire} = localProvider();
  const catalog: Catalog = await workbenchCatalog(ctx,signal);
  const settings = {...startSettings(catalog,'A100'),fallbackTiers:['L4','T4'] as GpuTier[]};
  const config = {schemaVersion:3,mode:'engine',runtime:{mixedPrecision:'bf16'}};
  const form = {mode:'engine',catalog,sheet:{settings,config}} as unknown as Form;
  const device = {busy:false,error:'',refresh:()=>undefined,info:undefined};
  expect(requestFor(form,device,config).fallbackTiers).toEqual(['L4']);
  const run = {providerId:'offline',engineId,config:{...settings,extraConfig:{stelaxisV3:config}}} as unknown as RunRecord;
  const restored = await restoreSheet({toast:vi.fn()} as unknown as Host,catalog,run,'replay');
  expect(restored.sheet.settings.fallbackTiers).toEqual(['L4']);
  expect(requestFor(form,device,{...config,mode:'script'}).fallbackTiers).toEqual(['L4','T4']);
  expect(requestFor(form,device,{...config,runtime:{mixedPrecision:'fp16'}}).fallbackTiers).toEqual(['L4','T4']);
  settings.hardware='T4';
  expect(hardwareIssue(form,device)).toContain('T4 不支持原生 BF16');
  expect(acquire).not.toHaveBeenCalled();
});

it('uses only public tier limits and preserves the lower bound in a restored request', async () => {
  const {ctx, acquire} = localProvider();
  const catalog: Catalog = await workbenchCatalog(ctx,signal);
  const provider = catalog.providers[0]!;
  expect(provider.fallbackVramMib).toEqual({A100:40_000,L4:22_500,T4:15_000,G4:96_000});
  expect(fallbackChoices(provider,'A100',0)).toEqual(['L4','T4']);
  expect(fallbackChoices(provider,'A100',22_528)).toEqual([]);
  expect(fallbackChoices(provider,'H100',22_528)).toEqual(['A100']);
  expect(fallbackChoices(provider,'H100',40_960)).toEqual([]);
  expect(fallbackChoices(provider,'G4',0)).toEqual([]);
  const settings = {...startSettings(catalog,'H100'),minVramMib:22_528,
    fallbackTiers:['L4','G4','A100','T4','A100'] as GpuTier[]};
  const config = {schemaVersion:3,mode:'script'};
  const form = {catalog,sheet:{settings,config}} as unknown as Form;
  const device = {busy:false,error:'',refresh:()=>undefined,info:undefined};
  expect(requestFor(form,device,config)).toMatchObject({hardware:'H100',minVramMib:22_528,fallbackTiers:['A100']});
  const toast = vi.fn();
  const run = {providerId:provider.id,engineId,config:{...settings,extraConfig:{stelaxisV3:config}}} as unknown as RunRecord;
  const replay = await restoreSheet({toast} as unknown as Host,catalog,run,'replay');
  expect(replay.sheet.settings).toMatchObject({hardware:'H100',minVramMib:22_528,fallbackTiers:['A100']});
  expect(toast).toHaveBeenCalledWith('warning',expect.stringContaining('原降档备选'));
  expect(acquire).not.toHaveBeenCalled();
});

it('quotes the larger primary variant without promoting it to a guaranteed fallback', async () => {
  const {ctx,provider,acquire} = localProvider();
  const catalog = await workbenchCatalog(ctx,signal);
  expect(catalog.providers[0]?.largerTierVramMib).toEqual({A100:81_920});
  const settings = {...startSettings(catalog,'A100'),fallbackTiers:['L4'] as GpuTier[]};
  const form = {catalog,sheet:{settings,config:{}}} as unknown as Form;
  provider.defaultMinVramMib = 71_680;
  const info = await hardwareStatus(ctx,{providerId:'offline',refresh:true},signal);
  const device = {info,busy:false,error:'',refresh:()=>undefined};
  expect(info.defaultMinVramMib).toBe(71_680);
  expect(info.rates.A100).toBe(9.59);
  expect(info.largerRates.A100).toEqual({rate:13.1,rateSource:'reference'});
  expect(hardwareIssue(form,device)).toBe('');
  expect(requestFor(form,device,{}).fallbackTiers).toBeUndefined();
  const payload = {providerId:'offline',hardware:'A100',minVramMib:0};
  expect(await inspectTarget(ctx,payload,signal)).toMatchObject({minVramMib:71_680,availableVramGb:80,rate:13.1});
  expect(await inspectTarget(ctx,{...payload,minVramMib:76_800},signal)).toMatchObject({availableVramGb:80,rate:13.1});
  expect(await inspectTarget(ctx,{...payload,minVramMib:22_528},signal)).toMatchObject({availableVramGb:40,rate:9.59});
  await expect(inspectTarget(ctx,{...payload,hardware:'H100',fallbackTiers:['A100']},signal)).rejects.toThrow('显存下限');
  provider.defaultMinVramMib = 81_921;
  await expect(inspectTarget(ctx,payload,signal)).rejects.toThrow('超过所选档位容量');
  expect(acquire).not.toHaveBeenCalled();
});

it('uses an exact provider default on new GPUs and blocks an intervening change before acquisition', async () => {
  const {ctx,acquire,provider} = localProvider();
  provider.defaultMinVramMib = 22_501;
  const catalog = await workbenchCatalog(ctx,signal);
  expect(catalog.providers[0]?.defaultMinVramMib).toBe(22_501);
  expect(fallbackChoices(catalog.providers[0],'H100',0)).toEqual(['A100']);
  const payload = {engineId,hardware:'H100',providerId:'offline',minVramMib:0};
  expect(()=>fromRequest(ctx,{...payload,fallbackTiers:['L4']})).toThrow('显存下限');
  await expect(inspectTarget(ctx,{...payload,fallbackTiers:['L4']},signal)).rejects.toThrow('显存下限');
  const target = await inspectTarget(ctx,payload,signal);
  expect(target.minVramMib).toBe(22_501);
  expect((await inspectTarget(ctx,{...payload,hardware:'CPU'},signal)).minVramMib).toBeUndefined();
  await expect(inspectTarget(ctx,{...payload,hardware:'T4'},signal)).rejects.toThrow('超过所选档位容量');
  provider.defaultMinVramMib = 39_000;
  await expect(allocate(ctx,'offline-test',target,signal)).rejects.toThrow('设置已变化');
  expect((await inspectTarget(ctx,{...payload,minVramMib:22_528},signal)).minVramMib).toBe(22_528);
  expect(acquire).not.toHaveBeenCalled();
});

it('rejects an infeasible fallback both on submission and before allocating a queued request', async () => {
  const {ctx,acquire} = localProvider();
  const good = {engineId,hardware:'H100',providerId:'offline',minVramMib:22_528,fallbackTiers:['A100']};
  expect(fromRequest(ctx,good).payload.fallbackTiers).toEqual(['A100']);
  expect((await inspectTarget(ctx,good,signal)).fallbackTiers).toEqual(['A100']);
  for (const bad of [{...good,minVramMib:40_960},{...good,hardware:'A100',fallbackTiers:['L4']}]) {
    expect(()=>fromRequest(ctx,bad)).toThrow('显存下限');
    await expect(inspectTarget(ctx,bad,signal)).rejects.toThrow('显存下限');
  }
  expect(acquire).not.toHaveBeenCalled();
});

it('keeps legacy providers compatible and never lets a declared bound override a harder limit', () => {
  expect(parseFallbacks(['L4'],'A100',22_528,false)).toEqual(['L4']);
  expect(parseFallbacks(['L4'],'A100',22_528,false,{L4:22_528})).toEqual(['L4']);
  expect(()=>parseFallbacks(['L4'],'A100',40_960,false,{L4:80_000})).toThrow();
  expect(()=>parseFallbacks(['L4'],'A100',0,false,{})).toThrow();
  expect(()=>parseFallbacks(['L4'],'A100',0,false,{L4:Infinity})).toThrow();
  expect(parseFallbacks(['L4'],'G4',0,false,{L4:22_500})).toBeUndefined();
  expect(parseFallbacks(['L4'],'A100',0,true,{L4:22_500})).toBeUndefined();
});
