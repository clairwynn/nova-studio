import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeSessionKey, type ComputeSession, type PluginContext } from '@stelaxis/plugin-sdk';
import { SlotLock, type AccountStore } from '../src/accountStore.js';
import { ColabLedgerStore, type ManagedSessionRecord } from '../src/ledger.js';
import { ColabCostGuard, type CostGuardDeps } from '../src/costGuard.js';
import { ColabProvisioner, type ProvisionerDeps } from '../src/provisioner.js';
import { finalizeAllocatedSession, type PostAllocContext } from '../src/provisionerPostAlloc.js';
import type { ColabDriver } from '../src/driverTypes.js';
import { createColabComputeProvider } from '../src/computeProvider.js';
import { claimManualSession, withLockOwners } from '../src/sessionOwnership.js';
import { SessionUsage } from '../src/sessionUsage.js';
import { registerColabRoutes } from '../src/server.js';
import type { PluginRouteDefinition } from '@stelaxis/plugin-sdk';

const owner = { id: 'offline-a', email: 'a@example.invalid', updatedAt: 100, createdAt: 100 };
const accountId = owner.id, name = 'mock', endpoint = 'test-ep', providerId = 'test.provider';
const session = {
  id: name, name, endpoint, accountId, providerId, status: 'running', hardware: 'L4',
  gpuName: 'NVIDIA L4', startedAt: new Date(100).toISOString(),
} as const;
const seed: ManagedSessionRecord = {
  name, endpoint, accountId, hardware: 'L4', gpuName: 'NVIDIA L4', highMem: false, startedAtMs: 100, lastSpendTickMs: 100,
  autoStopAtMs: 200, driveMounted: false, watchdogArmed: true, estimatedSpendCu: 52, guardWarnings: [],
  policy: { maxRuntimeSec: 300, idleTimeoutSec: 320, maxSpendCu: 30, minBalanceCu: 1, winddownGraceSec: 30 },
};
let dir: string, ledger: ColabLedgerStore;

function harness() {
  const calls = vi.fn(async (op: string, args: string[], _in: unknown, _timeout: number, guard: { check(): boolean; onDispatch(): void }) => {
    if (!guard.check()) return { ok: false };
    guard.onDispatch();
    return { ok: true, data: { endpoint: args[1] } };
  });
  const accounts = {
    slotLock: new SlotLock(), isOAuthInProgress: () => false, getActiveAccountId: () => accountId,
    listSaved: () => [owner], callHelper: calls,
  } as unknown as AccountStore;
  const updateWatchdogConfig = vi.fn(async () => true);
  const deployWatchdog = vi.fn(async () => true);
  const closeTunnelsForSession = vi.fn(async () => {});
  const onStopSession = vi.fn(async () => {});
  const execRunner = { updateWatchdogConfig, deployWatchdog };
  const guard = new ColabCostGuard({
    ledger, accounts, execRunner, onNotify: vi.fn(), getAccountUsage: () => null, closeTunnelsForSession,
  } as unknown as CostGuardDeps);
  const provisioner = new ColabProvisioner({
    providerId, ledger, accounts, execRunner, onChange: vi.fn(), onStopSession,
  } as unknown as ProvisionerDeps);
  const stop = vi.fn(async () => {});
  const provider = createColabComputeProvider(
    { pluginId: providerId, dataDir: dir, events: { emit: vi.fn() } } as unknown as PluginContext,
    { stopSession: stop, stopConfirmedSession: stop } as unknown as ColabDriver,
  );
  return { calls, updateWatchdogConfig, deployWatchdog, closeTunnelsForSession, onStopSession, guard, provider, provisioner, stop };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-guard-test-'));
  ledger = new ColabLedgerStore(dir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('protected session behavior', () => {
  it('blocks manual G4, RTX, unresolved, changed and name-only stops at the actual guard', async () => {
    const h = harness();
    const blocked = (target: Partial<ComputeSession> = {}) =>
      expect(h.guard.stopSession({ ...session, ...target }, 'user')).rejects.toMatchObject({ code:'compute_session_changed' });
    ledger.upsertManaged(seed);
    await blocked({ hardware:'G4' });
    await blocked({ gpuName:'NVIDIA RTX PRO 6000 Blackwell' });
    await blocked({ endpoint:undefined });
    await blocked({ startedAt:new Date(200).toISOString() });
    await blocked({ releaseHold:'paused' });
    await blocked({ releaseHold:'unarchived' });
    await blocked({ lockOwner:{ ownerRunId:'other', label:'other' } });
    ledger.upsertManaged({ ...seed, hardware:'G4' });
    await blocked();
    ledger.upsertManaged({ ...seed, gpuName:'RTX-PRO-6000' });
    await blocked();
    ledger.upsertManaged(seed);
    ledger.upsertPendingAllocation({ id:'pending-manual', accountId, sessionName:name, endpoint:null,
      hardware:'L4', endpointStatus:'unknown', status:'pending_verification', reason:'unknown_outcome',
      createdAtMs:1, updatedAtMs:1, detail:'fixture' });
    await blocked();
    expect(h.calls).not.toHaveBeenCalled();
    expect(h.closeTunnelsForSession).not.toHaveBeenCalled();
    expect(ledger.getManaged(endpoint)).toBeTruthy();
  });

  it('rechecks the route lock before manual dispatch and clears only a verified ordinary endpoint', async () => {
    ledger.upsertManaged(seed);
    const routes = new Map<string, PluginRouteDefinition>();
    let ownerId = '', changed = false, sent = 0;
    const runs = {
      getSessionLockOwner: () => ownerId ? { ownerRunId:ownerId, label:'stop' } : null,
      getSessionReleaseHold: () => ownerId ? 'busy' : undefined,
      acquireSessionLock: (_key:string, run:string) => {
        if (ownerId) return null;
        ownerId = run;
        return { dispose: () => { ownerId = ''; } };
      },
    };
    const accounts = {
      listSaved: () => [owner], getActiveAccountId: () => accountId,
      callHelper: async (op:string, args:string[], buffer:Buffer, _ms:number, check:{check():boolean}) => {
        if (op === 'assignments') return {ok:true,data:{accounts:[{id:accountId,ok:true,assignments:[]}]}};
        expect(op).toBe('unassign');
        expect(args).toEqual([accountId, endpoint]);
        expect(JSON.parse(buffer.toString())).toEqual(['L4',accountId,expect.stringMatching(/^\d+$/)]);
        if (changed) ownerId = 'another-job';
        if (!check.check()) return {ok:false,error:{kind:'compute_session_changed'}};
        sent++;
        return {ok:true};
      },
    };
    const guard = new ColabCostGuard({ providerId, ledger, accounts, ...runs, closeTunnelsForSession:vi.fn() } as unknown as CostGuardDeps);
    const ctx = { pluginId:providerId, runs, events:{emit:vi.fn(),on:()=>({dispose:vi.fn()})},
      registerRoute: (def:PluginRouteDefinition) => routes.set(def.path,def) } as unknown as PluginContext;
    registerColabRoutes(ctx, {
      getOverview: async () => ({ providerId, connected:true, canMutate:true, activeAccountId:accountId,
        sessionsFresh:true, sessions:[session], accounts:[], forwards:[] }),
      stopSession:guard.stopSession.bind(guard),
    } as unknown as ColabDriver);
    const stop = (body:unknown) => routes.get('/stop')!.handler({
      path:'/stop', method:'POST', params:{}, query:{}, headers:{}, signal:new AbortController().signal, body,
    });
    expect((await stop({ sessionName:name })).status).toBe(409);
    changed = true;
    expect((await stop({ sessionName:name, accountId, endpoint })).status).toBe(409);
    expect(sent).toBe(0);
    expect(ledger.getManaged(endpoint)).toBeTruthy();
    changed = false;
    expect((await stop({ sessionName:name, accountId, endpoint })).body).toEqual({ok:true});
    expect(sent).toBe(1);
    expect(ledger.getManaged(endpoint)).toBeNull();
    expect(ownerId).toBe('');
  });

  it('exposes conflicting live hardware instead of masking a new G4 as the previous L4', () => {
    ledger.upsertManaged(seed);
    const accounts = { getActiveAccountId: () => accountId, listSaved: () => [owner] } as unknown as AccountStore;
    const usage = new SessionUsage(accounts, ledger, providerId, () => null);
    usage.assignmentsByAccount.set(accountId, [
      { endpoint, variant: 'RTX PRO 6000', accelerator: 'L4', shape: 'STD', proxyHost: null },
    ]);
    const snapshot = usage.buildAccountsAndSessions();
    expect(snapshot.sessions).toMatchObject([{ endpoint, accountId, hardware: 'G4', unmanaged: true, releaseHold: 'pending' }]);
    expect(ledger.getManaged(endpoint)?.hardware).toBe('L4');
  });

  it('refuses fresh cleanup if a hold, competing owner, or unresolved name appears before dispatch', async () => {
    const h = harness();
    let hold: ComputeSession['releaseHold'] = 'unarchived';
    let locked = false;
    const guard = new ColabCostGuard({
      providerId, ledger, getSessionReleaseHold: () => hold,
      getSessionLockOwner: () => locked ? { ownerRunId: 'other', label: 'other' } : null,
      accounts: { slotLock: new SlotLock(), isOAuthInProgress: () => false, getActiveAccountId: () => accountId,
        listSaved: () => [owner], callHelper: h.calls },
    } as unknown as CostGuardDeps);
    await expect(guard.stopFreshAllocation(session, 'L4')).rejects.toMatchObject({ code: 'compute_session_changed' });
    hold = undefined;
    locked = true;
    await expect(guard.stopFreshAllocation(session, 'L4')).rejects.toMatchObject({ code: 'compute_session_changed' });
    locked = false;
    ledger.upsertPendingAllocation({
      id: 'pending-test', accountId, sessionName: name, endpoint: null, hardware: 'L4',
      endpointStatus: 'unknown', status: 'pending_verification', reason: 'unknown_outcome',
      createdAtMs: 1, updatedAtMs: 1, detail: 'fixture',
    });
    await expect(guard.stopFreshAllocation(session, 'L4')).rejects.toMatchObject({ code: 'compute_session_changed' });
    expect(h.calls).not.toHaveBeenCalled();
    ledger.clearPendingAllocation({ id: 'pending-test' });
    await guard.stopFreshAllocation(session, 'L4');
    expect(h.calls).toHaveBeenCalledOnce();
  });

  it('allows the exact manual deadline lock through the route and refuses a changed owner or a new hold', async () => {
    ledger.upsertManaged(seed);
    const h = harness();
    let lock: ComputeSession['lockOwner'] = null;
    let switched = false;
    let holding = false;
    const runs = {
      acquireSessionLock: (_key: string, ownerRunId: string, label: string) => {
        if (lock) return null;
        lock = { ownerRunId: switched ? 'other' : ownerRunId, label };
        return { dispose: () => { lock = null; } };
      },
      getSessionLockOwner: () => lock,
      getSessionReleaseHold: () => lock ? holding ? 'paused' : 'busy' : undefined,
    };
    const guard = new ColabCostGuard({
      providerId, ledger, ...runs,
      execRunner: { updateWatchdogConfig: h.updateWatchdogConfig, deployWatchdog: h.deployWatchdog },
    } as unknown as CostGuardDeps);
    const routes = new Map<string, PluginRouteDefinition>();
    const ctx = { pluginId: providerId, runs, events: { emit: vi.fn(), on: () => ({ dispose: vi.fn() }) },
      registerRoute: (def: PluginRouteDefinition) => routes.set(def.path, def) } as unknown as PluginContext;
    registerColabRoutes(ctx, {
      getOverview: async () => ({ providerId, connected: true, canMutate: true, activeAccountId: accountId,
        sessionsFresh: true, sessions: [session], accounts: [], forwards: [] }),
      setAutoStop: guard.setAutoStop.bind(guard), extendSession: guard.extendSession.bind(guard),
    } as unknown as ColabDriver);
    const call = (path: string, value: Record<string, number>) => routes.get(path)!.handler({
      path, method: 'POST', params: {}, query: {}, headers: {}, signal: new AbortController().signal,
      body: { sessionName: name, endpoint, accountId, ...value },
    });
    expect((await call('/sessions/set-auto-stop', { inSec: 600 })).body).toMatchObject({ ok: true });
    expect((await call('/extend', { bySec: 600 })).body).toMatchObject({ ok: true });
    expect(lock).toBeNull();
    switched = true;
    expect((await call('/sessions/set-auto-stop', { inSec: 600 })).status).toBe(400);
    switched = false;
    holding = true;
    expect((await call('/extend', { bySec: 600 })).body).toMatchObject({ ok: false });
    expect(h.deployWatchdog).toHaveBeenCalledOnce();
    expect(h.updateWatchdogConfig).toHaveBeenCalledOnce();
    expect(lock).toBeNull();
  });

  it('requires remote disarm acknowledgement when the startup timer installation receipt was lost', async () => {
    ledger.upsertManaged({ ...seed, watchdogArmed: false, idempotencyKey: 'startup',
      policy: { ...seed.policy, idleTimeoutSec: null } });
    const h = harness();
    const fresh = { ...session, reused: false, autoStopAt: seed.autoStopAtMs, watchdogArmed: false };
    h.updateWatchdogConfig.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('receipt missing'));
    await expect(h.guard.completeStartup(fresh, 'startup')).rejects.toThrow(/看门狗/);
    await expect(h.guard.completeStartup(fresh, 'startup')).rejects.toThrow(/receipt missing/);
    expect(ledger.getManaged(endpoint)?.autoStopAtMs).toBe(seed.autoStopAtMs);
    await h.guard.completeStartup(fresh, 'startup');
    expect(h.updateWatchdogConfig).toHaveBeenCalledTimes(3);
    expect(h.updateWatchdogConfig).toHaveBeenCalledWith(name, accountId,
      { deadline_epoch: null, idle_timeout_s: null, cancelled: true });
    expect(ledger.getManaged(endpoint)?.autoStopAtMs).toBeNull();
    expect(h.calls).not.toHaveBeenCalled();
  });

  it.each([
    { hardware: 'G4' as const }, { gpuName: 'NVIDIA RTX PRO 6000 Blackwell' }, { reused: true },
  ])('keeps protected hardware or reuse out of guard, timed stop and all release paths %j', async (change) => {
    ledger.upsertManaged({ ...seed, ...change });
    const h = harness();
    await h.guard.runGuardRound();
    expect(ledger.getManaged(name)?.guardWarnings.join('')).toContain('不自动停卡');
    await expect(h.guard.setAutoStop(name, accountId, 300)).rejects.toThrow(/受保护/);
    await expect(h.guard.extendSession(name, accountId)).resolves.toMatchObject({ ok: false });
    await expect(h.guard.extendSession(name, accountId, 600, 'sliding')).resolves.toMatchObject({ ok: true, autoStopAtMs: null });
    const confirmed = { session, expectedActiveAccountId: accountId, deadlineMs: Date.now() + 5000, signal: new AbortController().signal };
    await expect(h.guard.stopConfirmedSession(confirmed)).rejects.toMatchObject({ code: 'compute_session_changed' });
    await expect(h.guard.stopSession(session, 'automatic')).rejects.toMatchObject({ code: 'compute_session_changed' });
    await expect(h.provider.release(session)).rejects.toBeInstanceOf(Error);
    await expect(h.provider.releaseConfirmedSession!(confirmed)).rejects.toBeInstanceOf(Error);
    for (const fn of [h.calls, h.stop, h.closeTunnelsForSession, h.deployWatchdog, h.updateWatchdogConfig]) {
      expect(fn).not.toHaveBeenCalled();
    }
    expect(ledger.listRecentlyEnded()).toEqual([]);
  });

  it('still checks and enforces ordinary L4 budget limits with a bound endpoint, never by CLI name', async () => {
    ledger.upsertManaged(seed);
    const h = harness();
    await h.guard.runGuardRound();
    expect(h.calls).toHaveBeenCalledTimes(1);
    expect(h.calls.mock.calls[0]?.[0]).toEqual('unassign-confirmed');
    expect(h.calls.mock.calls[0]?.[1].slice(0, 4)).toEqual([accountId, endpoint, 'L4', accountId]);
    expect(ledger.listRecentlyEnded()).toMatchObject([{ endpoint, reason: 'cost_guard' }]);
    expect(h.closeTunnelsForSession).toHaveBeenCalledTimes(1);
  });

  it('holds reuse protection across cancellation and restart, including an earlier release request', async () => {
    ledger.upsertManaged(seed);
    const h = harness();
    let finish!: (ok: boolean) => void;
    const cancellation = new Promise<boolean>((resolve) => { finish = resolve; });
    h.updateWatchdogConfig.mockReturnValueOnce(cancellation);
    const pending = h.provisioner.acquire({ hardware: 'L4', reuseSession: name }, () => {});
    await vi.waitFor(() => expect(h.updateWatchdogConfig).toHaveBeenCalledTimes(1));
    try {
      expect(new ColabLedgerStore(dir).getManaged(endpoint)?.reused).toBe(true);
      await h.guard.runGuardRound();
      await expect(h.provider.release(session)).rejects.toMatchObject({ code: 'compute_session_changed' });
      expect(h.stop).not.toHaveBeenCalled();
    } finally { finish(true); }
    expect(await pending).toMatchObject({ reused: true, watchdogArmed: false, autoStopAt: null });
    expect(h.updateWatchdogConfig).toHaveBeenCalledWith(name, accountId,
      { cancelled: true, deadline_epoch: null, idle_timeout_s: null });
    expect(new ColabLedgerStore(dir).getManaged(endpoint)).toMatchObject({
      reused: true, watchdogArmed: false, autoStopAtMs: null, policy: { idleTimeoutSec: null, maxRuntimeSec: null },
    });
    expect(h.calls).not.toHaveBeenCalled();
    expect(h.onStopSession).not.toHaveBeenCalled();
    expect(h.deployWatchdog).not.toHaveBeenCalled();
  });

  it('refuses reuse if the old timer cannot be disarmed and never runs teardown as an error fallback', async () => {
    ledger.upsertManaged({ ...seed, idempotencyKey: 'repeat' });
    const h = harness();
    h.updateWatchdogConfig.mockResolvedValue(false);
    const event = vi.fn();
    await expect(h.provisioner.acquire({ hardware: 'L4', idempotencyKey: 'repeat' }, event)).rejects.toThrow(/已暂停复用/);
    expect(event).not.toHaveBeenCalled();
    expect(ledger.getManaged(endpoint)).toMatchObject({ reused: true, watchdogArmed: true });
    await h.guard.runGuardRound();
    expect(h.calls).not.toHaveBeenCalled();
    expect(h.onStopSession).not.toHaveBeenCalled();
    expect(h.deployWatchdog).not.toHaveBeenCalled();
    expect(ledger.listRecentlyEnded()).toEqual([]);
  });

  it.each(['requested', 'assignment', 'probe', 'mismatch'] as const)(
    'never arms the VM watchdog when G4 is detected by %s', async (evidence) => {
      const h = harness();
      const req = {
        hardware: evidence === 'requested' ? 'G4' : 'L4',
        idleTimeoutSec: 600, maxRuntimeSec: 1800, maxSpendCu: 10,
      };
      const ctx = {
        accountId, providerId, sessionName: name, accountEmail: owner.email, req,
        defaults: ledger.getDefaults(), ledger, ownershipVerified: true, signal: new AbortController().signal,
        onStopSession: h.onStopSession, emit: vi.fn(), attempt: 1, maxAttempts: 2,
        assignment: { endpoint, accelerator: evidence === 'assignment' || evidence === 'requested' ? 'G4' : 'L4', variant: 'GPU', shape: 'STD' },
        minVramMib: evidence === 'mismatch' ? 200000 : 2000,
        execRunner: { deployWatchdog: h.deployWatchdog, runDirectPython: async () => ({
          ok: true, stdout: 'STELAXIS_GPU:' + (evidence === 'probe' || evidence === 'mismatch' ? 'RTX PRO 6000' : 'NVIDIA L4') + ', 97500',
        }) },
      } as unknown as PostAllocContext;
      if (evidence !== 'requested') {
        await expect(finalizeAllocatedSession(ctx)).rejects.toThrow(/G4/);
        expect(ledger.listPendingAllocations()).toMatchObject([{ hardware: 'G4', endpoint }]);
      } else {
        await expect(finalizeAllocatedSession(ctx)).resolves.toMatchObject({
          status: 'ready', session: { hardware: 'G4', watchdogArmed: false, autoStopAt: null },
        });
      }
      expect(h.deployWatchdog).not.toHaveBeenCalled();
      expect(h.onStopSession).not.toHaveBeenCalled();
    });

  it('preserves G4 evidence from a failed probe even when the allocation receipt said L4', async () => {
    const h = harness();
    const probe = vi.fn(async () => ({
      ok:false, stdout:'STELAXIS_GPU:NVIDIA RTX PRO 6000 Blackwell, 97000\n', error:'fixture receipt interrupted',
    }));
    const opts = {
      accountId, providerId, sessionName:name, accountEmail:owner.email,
      req:{hardware:'L4',idempotencyKey:'g4-evidence'}, defaults:ledger.getDefaults(), ledger,
      ownershipVerified:true, signal:new AbortController().signal, onStopSession:h.onStopSession,
      emit:vi.fn(), attempt:1, maxAttempts:2, minVramMib:24000,
      assignment:{endpoint, accelerator:'L4', variant:'GPU', shape:'STD'},
      execRunner:{deployWatchdog:h.deployWatchdog, runDirectPython:probe},
    } as unknown as PostAllocContext;
    await expect(finalizeAllocatedSession(opts)).rejects.toThrow(/G4/);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(h.deployWatchdog).not.toHaveBeenCalled();
    expect(h.onStopSession).not.toHaveBeenCalled();
    expect(ledger.listPendingAllocations()).toMatchObject([{hardware:'G4',endpoint}]);
  });

  it('records an uncertain low-VRAM cleanup without sending a second stop', async () => {
    const h = harness();
    const uncertain = new Error('fixture stop receipt interrupted');
    h.onStopSession.mockRejectedValue(uncertain);
    const opts = {
      accountId, providerId, sessionName:name, accountEmail:owner.email,
      req:{hardware:'L4',idempotencyKey:'single-stop'}, defaults:ledger.getDefaults(), ledger,
      ownershipVerified:true, signal:new AbortController().signal, onStopSession:h.onStopSession,
      emit:() => { throw new Error('fixture observer'); }, attempt:1, maxAttempts:2, minVramMib:24000,
      assignment:{endpoint, accelerator:'L4', variant:'GPU', shape:'STD'},
      execRunner:{runDirectPython:async () => ({ok:true,stdout:'STELAXIS_GPU:NVIDIA L4, 21000\n'})},
    } as unknown as PostAllocContext;
    await expect(finalizeAllocatedSession(opts)).rejects.toBe(uncertain);
    expect(h.onStopSession).toHaveBeenCalledTimes(1);
    expect(ledger.listPendingAllocations()).toMatchObject([{reason:'unknown_outcome',endpoint}]);
  });

  it('limits a confirmed manual stop and tunnel cleanup to the exact account and endpoint', async () => {
    const other = {id:'offline-b',email:'b@example.invalid'};
    const otherEndpoint = 'test-ep-other';
    ledger.upsertManaged(seed);
    ledger.upsertManaged({...seed, accountId:other.id, endpoint:otherEndpoint});
    const close = vi.fn(async () => {});
    const call = vi.fn(async (operation: string, args: string[]) => operation === 'unassign'
      ? {ok:args[0] === other.id && args[1] === otherEndpoint}
      : {ok:true, data:{accounts:[{id:other.id,ok:true,assignments:[]}]}});
    const guard = new ColabCostGuard({
      ledger, accounts:{listSaved:() => [owner,other],getActiveAccountId:() => accountId,callHelper:call},
      closeTunnelsForSession:close,
    } as unknown as CostGuardDeps);
    await expect(guard.stopSession({...session,endpoint:otherEndpoint}, 'user')).rejects
      .toMatchObject({code:'compute_session_changed'});
    expect(call).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    await guard.stopSession({...session,accountId:other.id,endpoint:otherEndpoint}, 'user');
    expect(call.mock.calls.map(([operation,args]) => [operation,args])).toEqual([
      ['unassign',[other.id,otherEndpoint]],['assignments',[other.id]],
    ]);
    expect(close.mock.calls).toEqual([[name,other.id]]);
    expect(ledger.getManaged(name,accountId)?.endpoint).toBe(endpoint);
    expect(ledger.getManaged(name,other.id)).toBeNull();
  });

  it('reports a shared physical owner to both the overview and manual entry point', async () => {
    const lockOwner = { ownerRunId: 'from-comfy', label: '绘图' };
    const overview = { providerId, sessions: [session], sessionsFresh: true, activeAccountId: accountId,
      connected: true, canMutate: true, accounts: [], forwards: [] };
    const acquire = vi.fn(() => null);
    const read = vi.fn(() => lockOwner);
    const ctx = { runs: { acquireSessionLock: acquire, getSessionLockOwner: read } } as unknown as PluginContext;
    const driver = { getOverview: async () => overview } as unknown as ColabDriver;
    expect(withLockOwners(ctx, overview).sessions[0]?.lockOwner).toEqual(lockOwner);
    expect(await claimManualSession(ctx, driver, session, '手动操作')).toMatchObject({
      status: 409, body: { code: 'SESSION_LOCKED', fact: expect.stringContaining(lockOwner.label) },
    });
    expect(acquire).toHaveBeenCalledWith(computeSessionKey(session), expect.any(String), '手动操作');
  });

  it('guards manual stop vs deadline routes, host holds in costGuard, and watchdog writeback failures', async () => {
    const overview = { providerId, sessions: [{ ...session, reused: true }], sessionsFresh: true, activeAccountId: accountId,
      connected: true, canMutate: true, accounts: [], forwards: [] };
    let hold: ComputeSession['releaseHold'] = 'paused';
    const acquire = vi.fn(() => ({ dispose: vi.fn() }));
    const ctx = {
      pluginId: providerId,
      runs: { acquireSessionLock: acquire, getSessionLockOwner: () => null, getSessionReleaseHold: () => hold },
    } as unknown as PluginContext;
    const stopSession = vi.fn(async () => {});
    const extendSession = vi.fn(async () => ({ ok: true, autoStopAtMs: 999 }));
    const setAutoStop = vi.fn(async () => ({ ok: true, autoStopAtMs: 999, watchdogArmed: true }));
    const routes = new Map<string, PluginRouteDefinition>();
    const routeCtx = {
      ...ctx,
      events: { emit: vi.fn(), on: () => ({ dispose: () => {} }) },
      registerRoute: (def: PluginRouteDefinition) => { routes.set(`${def.method} ${def.path}`, def); },
    } as unknown as PluginContext;
    const driver = {
      getOverview: async () => overview, listPendingAllocations: () => [],
      stopSession, extendSession, setAutoStop,
    } as unknown as ColabDriver;
    registerColabRoutes(routeCtx, driver);
    const call = (key: string, body: unknown) => routes.get(key)!.handler({
      method: 'POST', path: key.split(' ')[1]!, params: {}, query: {}, headers: {}, body, signal: new AbortController().signal,
    });

    // Reused session with paused hold must block both stop and deadline mutations.
    expect((await call('POST /stop', { sessionName: name, endpoint, accountId })).status).toBe(409);
    expect((await call('POST /sessions/set-auto-stop', { sessionName: name, endpoint, accountId, inSec: 600 })).status).toBe(409);
    expect((await call('POST /extend', { sessionName: name, endpoint, accountId, bySec: 600 })).status).toBe(409);
    expect(stopSession).not.toHaveBeenCalled();
    expect(setAutoStop).not.toHaveBeenCalled();
    expect(extendSession).not.toHaveBeenCalled();

    // Idle archived reused session: still blocks deadline/extend, but allows explicit manual stop.
    hold = 'reused';
    expect((await call('POST /sessions/set-auto-stop', { sessionName: name, endpoint, accountId, inSec: 600 })).status).toBe(409);
    expect((await call('POST /extend', { sessionName: name, endpoint, accountId, bySec: 600 })).status).toBe(409);
    expect((await call('POST /stop', { sessionName: name, endpoint, accountId })).status ?? 200).toBe(200);
    expect(stopSession).toHaveBeenCalledOnce();

    // Host-held ordinary L4 must NOT be stopped by costGuard.runGuardRound() or armed by setAutoStop/extendSession.
    ledger.upsertManaged(seed);
    const h = harness();
    const heldGuard = new ColabCostGuard({
      providerId, ledger,
      accounts: { slotLock: new SlotLock(), isOAuthInProgress: () => false, getActiveAccountId: () => accountId, listSaved: () => [owner], callHelper: h.calls } as unknown as AccountStore,
      execRunner: { updateWatchdogConfig: h.updateWatchdogConfig, deployWatchdog: h.deployWatchdog } as unknown as CostGuardDeps['execRunner'],
      onNotify: vi.fn(), getAccountUsage: () => null, closeTunnelsForSession: h.closeTunnelsForSession,
      getSessionReleaseHold: () => 'unarchived',
    } as unknown as CostGuardDeps);
    await heldGuard.runGuardRound();
    expect(h.calls).not.toHaveBeenCalled();
    expect(ledger.getManaged(name)?.guardWarnings.join('')).toContain('暂不自动停卡');
    await expect(heldGuard.setAutoStop(name, accountId, 600)).rejects.toThrow(/占用|归档/);
    await expect(heldGuard.extendSession(name, accountId, 600, 'additive')).resolves.toMatchObject({ ok: false });

    // Watchdog writeback failure in extendLocked must throw instead of silently clearing watchdogArmed.
    h.updateWatchdogConfig.mockResolvedValueOnce(false);
    h.deployWatchdog.mockResolvedValueOnce(false);
    await expect(h.guard.extendSession(name, accountId, 600, 'additive')).rejects.toThrow(/看门狗/);
    expect(ledger.getManaged(endpoint)?.watchdogArmed).toBe(true);
  });
});
