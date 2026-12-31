import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeSessionKey, type ComputeOverview, type ComputeProvider, type ComputeSession } from '@stelaxis/plugin-sdk';
import { describe, expect, it, vi } from 'vitest';
import { createStelaxisServer } from '../src/app.js';

const id = 'offline.compute';
const approved: ComputeSession = {
  id: 'job', name: 'job', providerId: id, accountId: 'account-a', endpoint: 'm-s-fixture-1',
  hardware: 'L4', gpuName: 'NVIDIA L4', status: 'running', startedAt: '2026-12-27T08:22:00.000Z',
};

async function withProvider(exercise: (fixture: {
  ctx: Awaited<ReturnType<typeof createStelaxisServer>>;
  submitted: (session: unknown) => Promise<{ statusCode: number; json: () => unknown }>;
  overview: ComputeOverview;
  provider: ComputeProvider;
}) => Promise<void>) {
  const parent = fs.realpathSync(os.tmpdir());
  const prefix = 'stelaxis-p20-release-test-';
  const rootDir = fs.mkdtempSync(path.join(parent, prefix));
  const ctx = await createStelaxisServer({ rootDir, dataDir: path.join(rootDir, 'data') });
  const overview: ComputeOverview = {
    providerId: id, connected: true, canMutate: true, sessionsFresh: true, activeAccountId: 'account-a',
    accounts: [], forwards: [], sessions: [{ ...approved }],
  };
  const provider = {
    id, displayName: id,
    getOverview: vi.fn(async () => overview),
    release: vi.fn(async () => {}),
    releaseConfirmedSession: vi.fn(async () => {}),
  } as ComputeProvider;
  const registration = ctx.registry.registerComputeProvider(provider);
  try {
    await exercise({
      ctx, provider, overview,
      submitted: async (session) => ctx.app.inject({
        method: 'POST', url: '/api/core/compute/stop', payload: { providerId: id, session },
      }),
    });
  } finally {
    registration.dispose();
    await ctx.close();
    const real = fs.realpathSync(rootDir);
    if (path.dirname(real) === parent && path.basename(real).startsWith(prefix)) fs.rmSync(real, { recursive: true, force: true });
  }
}

describe('P20 confirmed compute release', () => {
  it('keeps quit checks open for an unlisted pending allocation without blocking an unrelated identity', async () => {
    await withProvider(async ({ ctx, provider, overview, submitted }) => {
      const read = async () => (await ctx.app.inject({url:'/api/core/compute/sessions?fresh=1'})).json();
      const waiting = {id:'allocation-1',accountId:'account-a',endpoint:null,sessionName:'pending-job',
        hardware:'L4' as const,status:'pending_verification' as const,reason:'fixture',detail:'fixture',createdAtMs:1,updatedAtMs:1};
      overview.sessions = [];
      overview.pendingAllocations = [waiting];
      expect(await read()).toMatchObject({ complete:false,sessions:[],errors:[{providerId:id,error:expect.stringContaining('待核对')}] });
      overview.pendingAllocations = [];
      provider.listPendingAllocations = () => [waiting];
      expect(await read()).toMatchObject({ complete:false,sessions:[],errors:[{providerId:id}] });
      overview.sessions = [{...approved}];
      expect(await read()).toMatchObject({ complete:false });
      expect((await submitted(approved)).statusCode).toBe(200);
      provider.listPendingAllocations = () => [{ ...waiting, sessionName: approved.name }];
      expect(await read()).toMatchObject({ complete:true,sessions:[{releaseHold:'pending'}],errors:[] });
      expect((await submitted(approved)).statusCode).toBe(409);
      provider.listPendingAllocations = undefined;
      overview.sessions = [];
      overview.connected = false;
      overview.canMutate = false;
      expect(await read()).toMatchObject({complete:true,sessions:[],errors:[]});
    });
  });

  it('requires a full, current, unique external stop identity and never falls back to provider.release', async () => {
    await withProvider(async ({ ctx, provider, overview }) => {
      ctx.publishControlToken(8675);
      ctx.db.setSetting('core', 'externalControlEnabled', true);
      ctx.db.setSetting('core', 'externalChangesEnabled', true);
      const send = (payload: Record<string, unknown>) => ctx.app.inject({
        method: 'POST', url: '/api/control/stop', payload,
        headers: { host: '127.0.0.1:8675', authorization: 'Bearer ' + ctx.controlToken },
      });
      const stop = () => send({ providerId: id, session: approved });
      expect((await send({ providerId: id, sessionName: approved.name })).statusCode).toBe(400);
      expect((await send({ providerId: id, session: approved, endpoint: 'other' })).statusCode).toBe(409);
      expect((await send({ providerId: id, session: { ...approved, endpoint: undefined } })).statusCode).toBe(409);
      for (const patch of [{ endpoint: 'other' }, { accountId: 'other' }, { hardware: 'G4' },
        { gpuName: 'NVIDIA RTX PRO 6000' }, { reused: true }, { releaseHold: 'pending' as const }]) {
        overview.sessions = [{ ...approved, ...patch }];
        expect((await stop()).statusCode).toBe(409);
      }
      overview.sessions = [approved, { ...approved, id: 'alias', endpoint: 'different' }];
      expect((await stop()).statusCode).toBe(409);
      overview.sessions = [approved];
      overview.activeAccountId = 'other';
      expect((await stop()).statusCode).toBe(409);
      overview.activeAccountId = approved.accountId;
      const lock = ctx.runs.acquireSessionLock(computeSessionKey(approved), 'other-job', 'fixture')!;
      try { expect((await stop()).statusCode).toBe(409); } finally { await lock.dispose(); }
      expect(provider.releaseConfirmedSession).not.toHaveBeenCalled();
      expect((await stop()).statusCode).toBe(200);
      expect(provider.releaseConfirmedSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        session: approved, expectedActiveAccountId: approved.accountId,
      }));
      expect(provider.release).not.toHaveBeenCalled();
      expect(ctx.runs.getSessionLockOwner(computeSessionKey(approved))).toBeNull();
    });
  });

  it('matches canonical time and hardware and calls only the fresh, identity-bound release path', async () => {
    await withProvider(async ({ submitted, provider }) => {
      const response = await submitted({ ...approved, hardware: 'l4', startedAt: '2026-12-27T16:22:00+08:00' });
      expect(response.statusCode).toBe(200);
      expect(provider.getOverview).toHaveBeenCalledOnce();
      expect(provider.getOverview).toHaveBeenCalledWith({ bypassCache: true });
      expect(provider.release).not.toHaveBeenCalled();
      expect(provider.releaseConfirmedSession).toHaveBeenCalledExactlyOnceWith({
        session: approved, expectedActiveAccountId: 'account-a',
        deadlineMs: expect.any(Number), signal: expect.any(AbortSignal),
      });
    });
  });

  it.each([
    { endpoint: 'm-s-replaced' }, { accountId: 'account-b' }, { startedAt: '2026-12-27T08:23:00Z' },
    { hardware: 'G4' }, { gpuName: 'RTX PRO 6000' }, { hardware: 'UNKNOWN' }, { unmanaged: true }, { reused: true },
    { startedAt: undefined }, { accountId: undefined },
  ])('declines changed, unknown or protected live identity (%j)', async (changes) => {
    await withProvider(async ({ submitted, overview, provider }) => {
      overview.sessions = [{ ...approved, ...changes }];
      const response = await submitted(approved);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ ok: false, code: 'compute_session_changed' });
      expect(provider.release).not.toHaveBeenCalled();
      expect(provider.releaseConfirmedSession).not.toHaveBeenCalled();
    });
  });

  it('declines duplicate, stale and timed-out lookups, and keeps unverified sessions visible', async () => {
    await withProvider(async ({ ctx, submitted, overview, provider }) => {
      overview.sessions = [approved, { ...approved, endpoint: 'm-s-second' }];
      expect((await submitted(approved)).statusCode).toBe(409);
      overview.sessions = [approved];
      overview.sessionsFresh = false;
      expect((await submitted(approved)).statusCode).toBe(409);
      const cached = await ctx.app.inject({ url: '/api/core/compute/sessions?fresh=1' });
      expect(cached.json()).toMatchObject({ complete: false, sessions: [approved], errors: [{ providerId: id }] });
      overview.sessions = [];
      expect((await ctx.app.inject({ url: '/api/core/compute/sessions?fresh=1' })).json()).toMatchObject({
        complete: false, sessions: [], errors: [{ providerId: id }],
      });
      const entered = Promise.withResolvers<void>();
      vi.mocked(provider.getOverview).mockImplementationOnce(() => {
        entered.resolve();
        return new Promise(() => {});
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = submitted(approved);
        await entered.promise;
        await vi.advanceTimersByTimeAsync(5_001);
        expect((await pending).statusCode).toBe(409);
      } finally { vi.useRealTimers(); }
      expect(provider.release).not.toHaveBeenCalled();
      expect(provider.releaseConfirmedSession).not.toHaveBeenCalled();
    });
  });

  it('distinguishes explicitly known no accounts from empty unverified output', async () => {
    await withProvider(async ({ ctx, overview }) => {
      overview.connected = false;
      overview.canMutate = false;
      overview.sessions = [];
      const read = () => ctx.app.inject({ url: '/api/core/compute/sessions?fresh=1' });
      expect((await read()).json()).toMatchObject({ complete: true, sessions: [], errors: [] });
      delete overview.sessionsFresh;
      expect((await read()).json()).toMatchObject({ complete: false, sessions: [], errors: [{ providerId: id }] });
    });
  });

  it('never lets an owned paused hold mask a different unresolved owner on the same endpoint', async () => {
    await withProvider(async ({ ctx }) => {
      const held=()=>ctx.runs.getSessionReleaseHold(approved);
      const train={ kind:'train' as const,providerId:id,pluginId:'offline.trainer',title:'Offline job',
        session:{...approved,reused:false},config:{},metrics:{},autoStop:false };
      ctx.runs.createRun({...train,id:'mine',status:'paused'});
      const lock=ctx.runs.acquireSessionLock(computeSessionKey(approved),'mine','pause')!;
      try {
        expect(held()).toBe('paused');
        ctx.runs.createRun({...train,id:'other',status:'paused'});
        expect(held()).toBe('pending');
        ctx.runs.updateRun('other',{status:'completed',metrics:{delivered:true,archivedAllRequiredTargets:false}});
        expect(held()).toBe('unarchived');
        ctx.runs.updateRun('other',{metrics:{delivered:true,archivedAllRequiredTargets:true}});
        expect(held()).toBe('paused');
        ctx.runs.createRun({...train,id:'older',status:'completed',session:{...approved,reused:true},
          metrics:{delivered:true,archivedAllRequiredTargets:true}});
        expect(held()).toBe('reused');
      } finally { await lock.dispose(); }
    });
  });

  it('protects pending, paused, active and unarchived sessions independently of the history page', async () => {
    await withProvider(async ({ctx,submitted,overview,provider})=>{
      const blocked=async (reason:string) => {
        const visible=await ctx.app.inject({url:'/api/core/compute/sessions?fresh=1'});
        expect(visible.json()).toMatchObject({sessions:[{releaseHold:reason}]});
        expect((await submitted(approved)).statusCode).toBe(409);
        expect(provider.releaseConfirmedSession).not.toHaveBeenCalled();
      };
      overview.pendingAllocations=[{id:'pending-1',accountId:'account-a',endpoint:null,sessionName:approved.name,
        hardware:'L4',status:'pending_verification',reason:'fixture',detail:'fixture',createdAtMs:1,updatedAtMs:2}];
      await blocked('pending');
      overview.pendingAllocations=[];
      provider.listPendingAllocations = () => [{id:'pending-2',accountId:'account-a',endpoint:null,sessionName:approved.name,
        hardware:'L4',status:'pending_verification',reason:'fixture',detail:'fixture',createdAtMs:1,updatedAtMs:2}];
      await blocked('pending');
      provider.listPendingAllocations = undefined;
      const key=computeSessionKey(approved);
      const lock=ctx.runs.acquireSessionLock(key,'owner-1','fixture')!;
      await blocked('busy');
      await lock.dispose();
      const train={kind:'train' as const,providerId:id,pluginId:'offline.trainer',title:'Offline job',
        session:{...approved,reused:false},config:{},metrics:{},autoStop:false};
      ctx.runs.createRun({...train,id:'paused-old',status:'paused'});
      for(let n=0;n<55;n++){
        ctx.runs.createRun({...train,id:'other-'+n,status:'completed',session:{...approved,endpoint:'different-'+n}});
      }
      await blocked('paused');
      ctx.runs.updateRun('paused-old',{status:'running',config:{launchPending:true}});
      await blocked('pending');
      ctx.runs.updateRun('paused-old',{config:{launchPending:false}});
      await blocked('busy');
      ctx.runs.updateRun('paused-old',{status:'completed',metrics:{delivered:true,archivedAllRequiredTargets:false}});
      await blocked('unarchived');
      const rolloutLock=ctx.runs.acquireSessionLock(key,'rollback-1','cleanup')!;
      try {
        expect(ctx.runs.getSessionReleaseHold(approved)).toBe('unarchived');
        await blocked('unarchived');
        const concurrent=ctx.runs.createRun({...train,id:'other-same-endpoint',status:'running'});
        expect(concurrent.status).toBe('running');
        expect(ctx.runs.getSessionReleaseHold(approved)).toBe('pending');
        await blocked('pending');
        ctx.runs.updateRun(concurrent.id,{status:'completed',metrics:{delivered:true,archivedAllRequiredTargets:true}});
        await blocked('unarchived');
      } finally { await rolloutLock.dispose(); }
      // Stale top-level booleans must not override failed status or failed deliveryState.
      ctx.runs.updateRun('paused-old',{status:'failed',metrics:{
        delivered:true,archivedAllRequiredTargets:true,
        deliveryState:{deliveryVerified:false,archivedAllRequiredTargets:false,retryable:true,failedTargets:[{target:'local',error:'corrupt'}]},
      } as Record<string,unknown>});
      await blocked('unarchived');
      // Successful retry-delivery updates deliveryState without needing top-level flags.
      ctx.runs.updateRun('paused-old',{status:'completed',metrics:{
        delivered:undefined,archivedAllRequiredTargets:undefined,
        deliveryState:{deliveryVerified:true,archivedAllRequiredTargets:true,retryable:false,failedTargets:[]},
      } as Record<string,unknown>});
      vi.mocked(provider.releaseConfirmedSession!).mockImplementationOnce(async()=>{
        expect(ctx.runs.acquireSessionLock(key,'racer','fixture')).toBeNull();
      });
      expect((await submitted(approved)).statusCode).toBe(200);
      expect(provider.releaseConfirmedSession).toHaveBeenCalledOnce();
      expect(ctx.runs.getSessionLockOwner(key)).toBeNull();
      ctx.runs.createRun({...train,id:'old-reuse',status:'completed',session:{...approved,reused:true},
        metrics:{delivered:true,archivedAllRequiredTargets:true}});
      const lateLock=ctx.runs.acquireSessionLock(key,'rollback-2','cleanup')!;
      try { expect(ctx.runs.getSessionReleaseHold(approved)).toBe('reused'); }
      finally { await lateLock.dispose(); }
    });
  });

  it('preserves both reused flag and stronger releaseHold on a reused session with a paused run', async () => {
    await withProvider(async ({ ctx, submitted, overview, provider }) => {
      overview.sessions = [{ ...approved, reused: true }];
      ctx.runs.createRun({
        id: 'reused-paused', pluginId: 'offline.trainer', kind: 'train', title: 'Reused paused',
        providerId: id, status: 'paused', session: { ...approved, reused: true }, config: {}, metrics: {}, autoStop: false,
      });
      const visible = await ctx.app.inject({ url: '/api/core/compute/sessions?fresh=1' });
      expect(visible.json()).toMatchObject({ sessions: [{ reused: true, releaseHold: 'paused' }] });
      expect(ctx.runs.getSessionReleaseHold({ ...approved, reused: true })).toBe('paused');
      expect((await submitted(approved)).statusCode).toBe(409);
      expect(provider.releaseConfirmedSession).not.toHaveBeenCalled();
    });
  });

  it('locks out a session reused by an active run, and declines providers without conditional release', async () => {
    await withProvider(async ({ ctx, submitted, provider }) => {
      ctx.runs.createRun({
        id: 'offline-reuse', pluginId: 'offline.trainer', kind: 'train', title: 'Offline reuse',
        providerId: id, status: 'running', session: { ...approved, reused: true }, config: {}, metrics: {}, autoStop: false,
      });
      expect((await submitted(approved)).statusCode).toBe(409);
      const visible = await ctx.app.inject({ url: '/api/core/compute/sessions?fresh=1' });
      expect(visible.json()).toMatchObject({ complete: true, sessions: [{ ...approved, reused: true }] });
      ctx.runs.updateRun('offline-reuse', { status: 'completed' });
      expect(provider.releaseConfirmedSession).not.toHaveBeenCalled();
      provider.releaseConfirmedSession = undefined;
      expect((await submitted(approved)).statusCode).toBe(409);
      expect(provider.release).not.toHaveBeenCalled();
    });
  });
});
