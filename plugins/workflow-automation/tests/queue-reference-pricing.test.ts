import { expect, it, vi } from 'vitest';
import type { ComputeProvider } from '@stelaxis/plugin-sdk';
import { inspectProviderOverview } from '../src/computeAccountGate.js';
import { findBudgetExceededReason } from '../src/computeGate.js';
import { retryCapacity } from '../src/computeRetry.js';
import { datasetSelectionKey, readTrainerDraft } from '../src/trainerDraft.js';
import { getUsableDraftCu } from '../src/useTrainerDraftEstimate.js';
import type { WorkflowNotifierPort, WorkflowQueueItem, WorkflowSettings } from '../src/types.js';
import type { WorkflowQueueStore } from '../src/queueStore.js';
import type { RunLifecycleDeps } from '../src/runLifecycle.js';

const notifier={redactSensitiveText:(s:string)=>s} as WorkflowNotifierPort;
const settings={minBalanceCu:5,maxTotalCuBudget:10} as WorkflowSettings;
const draft={
  datasetId:'fixture-set',datasetProviderId:'fixture.data',engineId:'stelaxis.training-engine',jobName:'fixture',
  hardware:'L4',profileId:'pack',learningRate:0.0001,loraRank:16,steps:500,expectedAccountId:'active',
};

it('retains the reference estimate through handoff, invalidates edits and budgets the full unrounded amount',async()=>{
  const source=readTrainerDraft({id:1,kind:'trainer.workflow-draft',payload:{
    mode:'queue',draft,estimatedCu:1.541,rateSource:'reference',autoRelayOnDisconnect:false,
  }});
  expect(source).toMatchObject({rateSource:'reference',estimatedCu:1.541,draft:{cuRateSource:'reference'}});
  const inputs={
    datasetKey:datasetSelectionKey({id:draft.datasetId,providerId:draft.datasetProviderId,name:''}),
    learningRates:[draft.learningRate],loraRanks:[draft.loraRank],stepsList:[draft.steps],
  };
  const amount=getUsableDraftCu(source,inputs);
  expect(amount).toBe(1.541);
  expect(getUsableDraftCu(source,{...inputs,stepsList:[501]})).toBeNull();
  expect(getUsableDraftCu(source,{...inputs,hardware:'A100'})).toBeNull();
  const store={getState:()=>({totalSpentCu:8}),heldCu:()=>0.46} as unknown as WorkflowQueueStore;
  expect(findBudgetExceededReason(store,null,settings,amount!)).toMatch(/队列/);
  let balance=6.54;
  const provider={id:'offline',supportsAccountBoundAcquire:true,getOverview:async()=>({
    connected:true,canMutate:true,sessionsFresh:true,activeAccountId:'active',sessions:[],forwards:[],
    accounts:[{id:'active',active:true,balanceCu:balance}],
  })} as unknown as ComputeProvider;
  const item={payload:draft,estimatedCu:amount} as unknown as WorkflowQueueItem;
  expect(await inspectProviderOverview(provider,notifier,item,settings)).toMatchObject({ok:false,lowBalance:true});
  balance=6.541;
  expect(await inspectProviderOverview(provider,notifier,item,settings)).toMatchObject({ok:true,accountId:'active'});
});

it('blocks a matching cooled tier without tripping the low balance breaker or rotating a bound account',async()=>{
  const switchAccount=vi.fn();
  const provider={id:'offline',supportsAccountBoundAcquire:true,switchAccount,getOverview:async()=>({
    connected:true,canMutate:true,sessionsFresh:true,activeAccountId:'active',sessions:[],forwards:[],
    accounts:[{id:'active',active:true,balanceCu:20,cooldownByTier:{L4:Date.now()+60_000}},
      {id:'other',active:false,balanceCu:50}],
  })} as unknown as ComputeProvider;
  const check=(hardware:string,reuseSession?:string)=>inspectProviderOverview(provider,notifier,
    {payload:{...draft,hardware,reuseSession},estimatedCu:2,autoSwitchAccountOnLowCu:true} as unknown as WorkflowQueueItem,settings);
  const blocked=await check('L4');
  expect(blocked).toMatchObject({ok:false,blockReason:expect.stringContaining('冷却')});
  expect(blocked.lowBalance).not.toBe(true);
  expect(await check('T4')).toMatchObject({ok:true,accountId:'active'});
  expect(await check('L4','existing')).toMatchObject({ok:true,accountId:'active'});
  expect(switchAccount).not.toHaveBeenCalled();
});

it('rejects a cooled switch candidate and inspects the chosen tier again after switching',async()=>{
  let active='old';
  let allowCandidate=false;
  const switchAccount=vi.fn(async(id:string)=>{active=id;return {ok:true,message:'ok'};});
  const provider={id:'offline',supportsAccountBoundAcquire:true,switchAccount,getOverview:async()=>({
    connected:true,canMutate:true,sessionsFresh:true,activeAccountId:active,sessions:[],forwards:[],
    accounts:['old','cooled','candidate'].map(id=>({id,active:id===active,balanceCu:id==='old'?2:id==='cooled'?80:25,
      cooldownByTier:id==='cooled'||id==='candidate'&&(!allowCandidate||active===id)?{L4:Date.now()+60_000}:undefined})),
  })} as unknown as ComputeProvider;
  const inspect=()=>inspectProviderOverview(provider,notifier,
    {payload:{hardware:'L4'},estimatedCu:2,autoSwitchAccountOnLowCu:true} as unknown as WorkflowQueueItem,settings);
  const waiting=await inspect();
  expect(waiting).toMatchObject({ok:false,blockReason:expect.stringContaining('冷却')});
  expect(waiting.lowBalance).not.toBe(true);
  expect(switchAccount).not.toHaveBeenCalled();
  allowCandidate=true;
  const outcome=await inspect();
  expect(switchAccount.mock.calls).toEqual([['candidate']]);
  expect(outcome.ok).toBe(false);
});

it('requeues a late 503 capacity lock but never retries an uncertain dispatch',()=>{
  const item={id:'fixture'} as WorkflowQueueItem;
  const deps={now:()=>1000,emitQueueUpdated:vi.fn(),store:{getState:()=>({paused:false}),
    mutateItem:(_id:string,change:(value:WorkflowQueueItem)=>void)=>change(item)}} as unknown as RunLifecycleDeps;
  expect(retryCapacity(deps,item,'当前账号的所选档位暂无可用算力（503），仍在冷却期')).toBe(true);
  expect(item.status).toBe('waiting_schedule');
  expect(retryCapacity(deps,item,'云端 503，结果待核对')).toBe(false);
});
