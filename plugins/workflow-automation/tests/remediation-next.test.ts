import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {expect,it,vi} from 'vitest';
import { stageConfig } from '../src/pipelineSchema.js';
import { experiment } from '../src/experiment.js';
import { pendingSwitchJournal } from '../src/pendingSwitch.js';
import { inspectProviderOverview } from '../src/computeAccountGate.js';
import type { ComputeProvider } from '@stelaxis/plugin-sdk';
import type { WorkflowQueueItem, WorkflowNotifierPort, WorkflowSettings } from '../src/types.js';

it('preserves flat engine stage cost and explicit owners',()=>{
  const stage=stageConfig({title:'fixture',config:{mode:'engine',modelPackId:'fixture',datasets:[{id:'ds'}],
    providerId:'compute',hardware:'A100',estimatedCu:42,datasetProviderId:'dataset.fixture'}},true);
  expect(stage.config).toMatchObject({providerId:'compute',hardware:'A100',estimatedCu:42,datasetProviderId:'dataset.fixture',datasetId:'ds'});
});

it('scales only train images in a resolution grid and preserves regularization metadata',()=>{
  const baseJobSpec={estimatedCu:10,datasetId:'ds',extraConfig:{stelaxisV3:{mode:'engine',modelPackId:'fixture',
    datasets:[{id:'ds',resolution:[512]},{id:'reg',isReg:true,resolution:[512]}]}}};
  const preview=experiment({baseJobSpec,axes:{dimensions:{resolution:[1024]}},maxCombinations:4},'fixture','batch');
  const item=preview.items[0]!;
  expect(item.estimatedCu).toBe(25);
  expect(item.payload.extraConfig).toMatchObject({stelaxisV3:{datasets:[{resolution:[1024]},{isReg:true,resolution:[512]}]}});
});

it('keeps a failed switch durable and dispatches only after a fresh bound account is confirmed',async()=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'queue-next-fixture-'));
  try{
    let active='old',fresh=true;
    const switchAccount=vi.fn(async()=>{throw new Error('fixture interrupted');});
    const provider={id:'fixture',supportsAccountBoundAcquire:true,switchAccount,
      getOverview:async()=>({connected:true,canMutate:true,sessionsFresh:fresh,activeAccountId:active,sessions:[],forwards:[],
        accounts:[{id:'old',balanceCu:5},{id:'next',balanceCu:20}]})} as unknown as ComputeProvider;
    const notifier={redactSensitiveText:(s:string)=>s} as WorkflowNotifierPort;
    const item={payload:{},autoSwitchAccountOnLowCu:true} as WorkflowQueueItem;
    const settings={minBalanceCu:5} as WorkflowSettings;
    const inspect=()=>inspectProviderOverview(provider,notifier,item,settings,undefined,pendingSwitchJournal(dataDir));
    expect(await inspect()).toMatchObject({ok:false});
    expect(pendingSwitchJournal(dataDir)?.get('fixture')).toEqual({from:'old',target:'next'});
    active='next';fresh=false;
    expect(await inspect()).toMatchObject({ok:false});
    fresh=true;
    expect(await inspect()).toMatchObject({ok:true,accountId:'next'});
    expect(pendingSwitchJournal(dataDir)?.get('fixture')).toBeUndefined();
    expect(switchAccount).toHaveBeenCalledTimes(1);
  }finally{fs.rmSync(dataDir,{recursive:true,force:true});}
});

it('counts settled and held CU against the next quote and allows an exact fit', async () => {
  const {exceedsCuBudget,findBudgetExceededReason}=await import('../src/computeGate.js');
  const store={getState:()=>({totalSpentCu:4}),getBatch:()=>({name:'fixture',maxTotalCuBudget:6}),
    getBatchSpentCu:()=>2,heldCu:()=>1.5} as unknown as import('../src/queueStore.js').WorkflowQueueStore;
  const settings={maxTotalCuBudget:10} as WorkflowSettings;
  expect(findBudgetExceededReason(store,'fixture',settings,2.5)).toBeNull();
  expect(findBudgetExceededReason(store,'fixture',settings,2.51)).toMatch(/批次/);
  expect(findBudgetExceededReason(store,null,settings,4.50001)).toMatch(/队列/);
  expect(exceedsCuBudget(0.1+0.2,0.3)).toBe(false);
});

it('keeps a manual or unknown session intact and blocks quotes that exceed usable account CU', async () => {
  const switchAccount=vi.fn();
  let balanceCu=2;
  let status='running';
  const provider={id:'fixture',supportsAccountBoundAcquire:true,switchAccount,
    getOverview:async()=>({connected:true,canMutate:true,sessionsFresh:true,activeAccountId:'old',forwards:[],
      sessions:[{id:'manual',hardware:'L4',status}],accounts:[{id:'old',balanceCu},{id:'next',balanceCu:30}]})} as unknown as ComputeProvider;
  const notifier={redactSensitiveText:(s:string)=>s} as WorkflowNotifierPort;
  const item={payload:{},estimatedCu:20,autoSwitchAccountOnLowCu:true} as WorkflowQueueItem;
  const settings={minBalanceCu:5} as WorkflowSettings;
  const inspect=()=>inspectProviderOverview(provider,notifier,item,settings);
  await expect(inspect()).resolves.toMatchObject({ok:false,blockReason:expect.stringMatching(/现有会话/)});
  status='unknown';
  await expect(inspect()).resolves.toMatchObject({ok:false,blockReason:expect.stringMatching(/现有会话/)});
  status='stopped';balanceCu=19;
  await expect(inspect()).resolves.toMatchObject({ok:false,lowBalance:true,blockReason:expect.stringMatching(/预计消耗/)});
  expect(switchAccount).not.toHaveBeenCalled();
});

it('keeps the quoted spend above both balance floors and never switches to a pending account', async () => {
  const switchAccount = vi.fn();
  let balanceCu = 24, next = 24, pending = '';
  const provider = {
    id: 'fixture', supportsAccountBoundAcquire: true, switchAccount,
    listPendingAllocations: () => pending ? [{ accountId: pending, endpoint: null, sessionName: 'waiting' }] : [],
    getOverview: async () => ({
      connected: true, canMutate: true, sessionsFresh: true, activeAccountId: 'old', forwards: [], sessions: [],
      accounts: [{ id: 'old', active: true, balanceCu }, { id: 'next', active: false, balanceCu: next }],
    }),
  } as unknown as ComputeProvider;
  const notifier = { redactSensitiveText: (s: string) => s } as WorkflowNotifierPort;
  const item = { payload: {}, estimatedCu: 20, autoSwitchAccountOnLowCu: true } as WorkflowQueueItem;
  const settings = { minBalanceCu: 5 } as WorkflowSettings;
  const inspect = () => inspectProviderOverview(provider, notifier, item, settings);
  expect(await inspect()).toMatchObject({ ok: false, lowBalance: true });
  balanceCu = 25;
  expect(await inspect()).toEqual({ ok: true, accountId: 'old' });
  item.payload.minBalanceCu = 6;
  expect(await inspect()).toMatchObject({ ok: false, lowBalance: true });
  balanceCu = 2;
  expect(await inspect()).toMatchObject({ ok: false });
  next = 50;
  pending = 'next';
  expect(await inspect()).toMatchObject({ ok: false });
  balanceCu = 30;
  pending = 'old';
  expect(await inspect()).toMatchObject({ ok: false, blockReason: expect.stringMatching(/待核实/) });
  expect(switchAccount).not.toHaveBeenCalled();
});

it('drops a pending dispatch when a pause or cancellation arrives during account verification', async () => {
  const {dispatchNext}=await import('../src/dispatch.js');
  type Options=Parameters<typeof dispatchNext>[0];
  type Deps=Parameters<typeof dispatchNext>[1];
  type Api=Parameters<typeof dispatchNext>[3];
  const item={id:'fixture',payload:{},status:'queued',estimatedCu:1,batchId:null} as WorkflowQueueItem;
  const dispatchJob=vi.fn(), mutateItem=vi.fn();
  const store={pickNextDispatchable:()=>item,getState:()=>({totalSpentCu:0}),heldCu:()=>0,listItems:()=>[],mutateItem};
  const opts={store,getSettings:()=>({maxTotalCuBudget:10}),ctx:{runs:{listRuns:()=>[]},registry:{getComputeProvider:()=>undefined}},
    executor:{checkTrainingReady:async()=>({available:true}),dispatchJob}} as unknown as Options;
  const deps={store,now:()=>0} as unknown as Deps;
  let canDispatch=true;
  const api={retry:{inspect:async()=>{canDispatch=false;return {ok:true,accountId:'fixture'};}},
    canDispatch:()=>canDispatch} as unknown as Api;
  await dispatchNext(opts,deps,new AbortController().signal,api);
  expect(canDispatch).toBe(false);
  expect(mutateItem).not.toHaveBeenCalled();
  expect(dispatchJob).not.toHaveBeenCalled();
});

it('progresses compute retry backoff 15s->30s->60s->300s and wakes immediately on manual wake', async () => {
  const { ComputeRetry } = await import('../src/computeRetry.js');
  const retry = new ComputeRetry();
  const provider = { id: 'fixture' } as unknown as ComputeProvider;
  let clock = 1_000;
  const check = vi.fn(async () => ({ ok: false, blockReason: '余额未知' }));
  expect(await retry.inspect(provider, () => clock, check)).toBeDefined();
  clock += 14_999;
  expect(await retry.inspect(provider, () => clock, check)).toBeUndefined();
  clock += 1;
  expect(await retry.inspect(provider, () => clock, check)).toBeDefined();
  clock += 29_999;
  expect(await retry.inspect(provider, () => clock, check)).toBeUndefined();
  clock += 1;
  expect(await retry.inspect(provider, () => clock, check)).toBeDefined();
  clock += 59_999;
  expect(await retry.inspect(provider, () => clock, check)).toBeUndefined();
  clock += 1;
  expect(await retry.inspect(provider, () => clock, check)).toBeDefined();
  clock += 299_999;
  expect(await retry.inspect(provider, () => clock, check)).toBeUndefined();
  clock += 1;
  expect(await retry.inspect(provider, () => clock, check)).toBeDefined();
  expect(check).toHaveBeenCalledTimes(5);
  retry.wake();
  expect(await retry.inspect(provider, () => clock, check)).toBeDefined();
  expect(check).toHaveBeenCalledTimes(6);
});

it('requeues capacity variants (TooManyAssignmentsError, 503_exhausted, 412_limit, Colab 返回 503) without tripping breaker, but excludes download 503', async () => {
  const { retryCapacity } = await import('../src/computeRetry.js');
  const mutateItem = vi.fn();
  const emitQueueUpdated = vi.fn();
  const deps = {
    store: { getState: () => ({ paused: false }), mutateItem },
    now: () => 10_000,
    emitQueueUpdated,
  } as unknown as import('../src/runLifecycle.js').RunLifecycleDeps;
  const item = { id: 'q1', userCancelled: false, cancelRequested: false } as WorkflowQueueItem;
  for (const msg of ['TooManyAssignmentsError', '503_exhausted', '412_limit', 'Colab 返回 503', '所有算力账号均在冷却中']) {
    expect(retryCapacity(deps, item, msg)).toBe(true);
  }
  expect(retryCapacity(deps, item, '分配失败', undefined, 'capacity_503')).toBe(true);
  expect(retryCapacity(deps, item, '模型源下载返回 HTTP 503')).toBe(false);
});

it('allows /notify-test to exercise an unsaved webhook URL even when saved webhookEnabled is false', async () => {
  const { createWorkflowNotifier } = await import('../src/notifier.js');
  const transport = vi.fn(async () => ({ ok: true, status: 200 }));
  const notifier = createWorkflowNotifier({
    emitEvent: () => {},
    getSettings: () => ({ webhookUrl: '', webhookSecret: '', webhookFormat: 'auto', desktopNotify: false, webhookEnabled: false }),
    transport,
  });
  const res = await notifier.notify(
    { level: 'info', title: 'test', body: 'body', eventType: 'test' },
    { webhookUrl: 'https://hooks.example.com/notify', webhookEnabled: true, desktopNotify: false },
  );
  expect(res).toMatchObject({ desktopEmitted: false, webhookAttempted: true, webhookOk: true });
  expect(transport).toHaveBeenCalledTimes(1);
});
