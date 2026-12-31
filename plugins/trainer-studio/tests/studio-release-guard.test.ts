import { expect, it, vi } from 'vitest';
import type { ComputeOverview, ComputeSession, ComputeProvider, PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import type { RunDeliveryState } from '../src/delivery.js';
import type { TrainerRunMetrics } from '../src/monitor.js';
import { canReleasePaused, finishSession, inspectTarget } from '../src/v3/compute.js';

function fixture() {
  const session: ComputeSession = { id:'id', name:'name', providerId:'fixture', accountId:'local', startedAt:'one',
    endpoint:'endpoint', status:'running', hardware:'L4', reused:false };
  const receipt: RunDeliveryState = { deliveryVerified:true, archivedAllRequiredTargets:true, requiredTargets:['local','remote_drive'],
    completedTargets:['local','remote_drive'], failedTargets:[], manifestSha256:'b'.repeat(64),
    loraFiles:[], comfyImported:false, deliveredEventEmitted:true, retryable:false };
  const saved = structuredClone(receipt);
  const row: RunRecord = { id:'run', kind:'train', pluginId:'trainer', providerId:'fixture', engineId:'engine', title:'fixture',
    status:'finishing', session:{...session}, remoteRunDir:'/content/runs/run-1', logOffset:0, autoStop:true,
    config:{ launchPending:false, launchAttempt:1, autoStopOnFinish:true, hardware:'L4' },
    metrics:{ deliveryState:saved } as TrainerRunMetrics, startedAt:1, updatedAt:1, finishedAt:null };
  const lock = { ownerRunId:'run', label:'owner' };
  const live: ComputeSession = {...session};
  const pendingAllocations: Array<{ accountId:string; sessionName:string; endpoint:string|null }> = [];
  const providerPending: Array<{ accountId:string; sessionName:string; endpoint:string|null }> = [];
  const view = { connected:true, canMutate:true, sessionsFresh:true, activeAccountId:'local', sessions:[live], pendingAllocations };
  const releaseConfirmedSession = vi.fn(async () => {});
  const provider = {
    id:'fixture',
    getOverview:vi.fn(async () => view),
    listPendingAllocations:vi.fn(() => providerPending),
    releaseConfirmedSession,
  };
  const ctx = { pluginId:'trainer', runs:{ getRun:() => structuredClone(row), getSessionLockOwner:() => lock } };
  const controller = new AbortController();
  const run = () => finishSession(ctx as unknown as PluginContext, 'run', provider as unknown as ComputeProvider,
    session, receipt, controller.signal);
  return {row, saved, live, view, lock, run, session, controller, releaseConfirmedSession, provider, providerPending, ctx};
}

it('lets only one completion check release a particular physical session at a time', async () => {
  const f = fixture();
  expect(await Promise.all([f.run(), f.run()])).toEqual([true, false]);
  expect(f.releaseConfirmedSession).toHaveBeenCalledOnce();
});

it('refuses a changed account, pending allocation, other owner, reused session or duplicate endpoint on paused release', () => {
  const f = fixture();
  f.row.status = 'paused';
  const before = structuredClone(f.row);
  const check = () => canReleasePaused(f.ctx as unknown as PluginContext, before, f.row,
    f.provider as unknown as ComputeProvider, f.view as unknown as ComputeOverview);
  f.live.releaseHold = 'paused';
  expect(check()).toBe(true);
  for (const hold of ['unarchived', 'pending', 'reused'] as const) {
    f.live.releaseHold = hold;
    expect(check()).toBe(false);
  }
  f.live.releaseHold = 'paused';
  f.view.sessions.push({ ...f.live, name: 'second' });
  expect(check()).toBe(false);
  f.view.sessions.pop();
  f.view.activeAccountId = 'other';
  expect(check()).toBe(false);
  f.view.activeAccountId = 'local';
  f.live.lockOwner = { ownerRunId:'other', label:'other' };
  expect(check()).toBe(false);
  f.live.lockOwner = null;
  f.providerPending.push({ accountId:'local', sessionName:'name', endpoint:null });
  expect(check()).toBe(false);
  f.providerPending.pop();
  f.row.session!.gpuName = 'NVIDIA RTX PRO 6000';
  expect(check()).toBe(false);
  f.row.session!.gpuName = 'L4';
  f.row.config.launchAttempt = 2;
  expect(check()).toBe(false);
});

it('resumes only the owning paused run and rejects unresolved or ambiguous reuse before allocation', async () => {
  const f = fixture();
  f.row.status = 'paused';
  f.live.releaseHold = 'paused';
  Object.assign(f.view, { accounts: [{ id:'local', active:true, balanceCu:100 }] });
  Object.assign(f.provider, { supportsAccountBoundAcquire:true, packAndUploadDir:vi.fn() });
  const ctx = { ...f.ctx, registry:{getComputeProvider:()=>f.provider} } as unknown as PluginContext;
  const inspect = () => inspectTarget(ctx, { hardware:'L4', reuseSession:'id' }, f.controller.signal, 'local', 'run');
  await expect(inspect()).resolves.toMatchObject({reuse:{id:'id'}, autoStop:false});
  f.row.session!.startedAt = 'different';
  await expect(inspect()).rejects.toThrow(/仍在使用/);
  f.row.session!.startedAt = 'one';
  f.view.pendingAllocations.push({ accountId:'local', sessionName:'name', endpoint:null });
  await expect(inspect()).rejects.toThrow(/待核实/);
  f.view.pendingAllocations.pop();
  f.view.sessions.push({ ...f.live, id:'another' });
  await expect(inspect()).rejects.toThrow(/待核实/);
});

it('releases a verified, still-owned, fresh allocation with a persisted archive receipt', async () => {
  const f = fixture();
  expect(await f.run()).toBe(true);
  expect(f.releaseConfirmedSession).toHaveBeenCalledOnce();
  expect(f.releaseConfirmedSession).toHaveBeenCalledWith(expect.objectContaining({ session:f.session, expectedActiveAccountId:'local' }));
});

it('fails closed when eligibility changes during the fresh overview request', async () => {
  const changes: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.row.status = 'paused'; }, f => { f.row.autoStop = false; },
    f => { f.row.config.launchAttempt = 2; }, f => { f.row.config.launchPending = true; },
    f => { f.row.config.reuseSession = 'id'; }, f => { f.row.session!.reused = true; },
    f => { f.row.session!.releaseHold = 'unarchived'; },
    f => { f.session.releaseHold = 'pending'; },
    f => { f.row.session!.gpuName = 'NVIDIA RTX PRO 6000'; },
    f => { f.row.config.hardware = 'G4'; }, f => { f.live.gpuName = 'G4'; },
    f => { f.saved.completedTargets.pop(); }, f => { f.saved.archivedAllRequiredTargets = false; },
    f => { f.saved.manifestSha256 = 'a'.repeat(64); }, f => { f.saved.retryable = true; },
    f => { f.view.pendingAllocations.push({accountId:'local', sessionName:'name', endpoint:null}); },
    f => { f.providerPending.push({accountId:'local', sessionName:'name', endpoint:null}); },
    f => { f.live.releaseHold = 'paused'; }, f => { f.live.releaseHold = 'pending'; },
    f => { f.live.releaseHold = 'unarchived'; }, f => { f.live.releaseHold = 'reused'; },
    f => { f.live.lockOwner = { ownerRunId:'other',label:'other' }; }, f => { f.lock.ownerRunId = 'other'; },
    f => { f.view.sessions.push({...f.live, id:'new'}); }, f => { f.controller.abort(); },
  ];
  for (const change of changes) {
    const f = fixture();
    const pending = f.run();
    expect(f.provider.getOverview).toHaveBeenCalledOnce();
    change(f);
    expect(await pending, String(change)).toBe(false);
    expect(f.releaseConfirmedSession).not.toHaveBeenCalled();
  }
});
