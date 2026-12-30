import { expect, it, vi } from 'vitest';
import type { ComputeSession, ComputeProvider, PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import type { RunDeliveryState } from '../src/delivery.js';
import type { TrainerRunMetrics } from '../src/monitor.js';
import { finishSession } from '../src/v3/compute.js';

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
  return {row, saved, live, view, lock, run, session, controller, releaseConfirmedSession, provider, providerPending};
}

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
