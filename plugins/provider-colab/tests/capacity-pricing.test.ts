import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GpuTier, PluginContext } from '@stelaxis/plugin-sdk';
import { SlotLock } from '../src/accountStore.js';
import { AccountCooldownTracker, type AccountCooldownEntry } from '../src/accountCooldown.js';
import { createColabComputeProvider } from '../src/computeProvider.js';
import { DriverOverview } from '../src/driverOverview.js';
import type { ColabDriver } from '../src/driverTypes.js';
import { DEFAULT_COLAB_SETTINGS } from '../src/ledger.js';
import { ColabProvisioner, type ProvisionerDeps } from '../src/provisioner.js';
import { selectBestAccount } from '../src/accountRouter.js';
import { CapacityWindow } from '../src/capacityWindow.js';

const account = { id: 'fixture-a', email: 'a@example.invalid', createdAt: 1, updatedAt: 1 };
const providerId = 'fixture.compute';
const bound = { hardware: 'H100' as const, expectedAccountId: account.id, autoSwitchAccount: true, minVramMib: 0, minBalanceCu: 5 };

function harness(cooldowns = new AccountCooldownTracker()) {
  const state = { balance: 50, onRead: () => {} };
  const patch = vi.fn(async () => ({ ok: true, state: 'active', summary: 'fixture' }));
  const switchAccount = vi.fn(async () => { throw new Error('no account change expected'); });
  const runWslScript = vi.fn(async (_distro: string, script: string) => {
    if (script.includes('STELAXIS_STATE_EP:')) return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    return { ok: false, exitCode: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' };
  });
  const accounts = {
    slotLock: new SlotLock(), getActiveAccountId: () => account.id, listSaved: () => [account],
    callHelper: async () => {
      state.onRead();
      return { ok: true, data: { accounts: [{ id: account.id, ok: true, assignments: [] }] } };
    },
  };
  const p = new ColabProvisioner({
    providerId, pluginRootDir: 'C:/fixture/provider-colab', getDistro: () => 'fixture',
    getColabPath: () => 'colab', getPythonPath: () => 'python3', accounts, cooldowns,
    ledger: { getDefaults: () => DEFAULT_COLAB_SETTINGS, listManaged: () => [] },
    getAccountUsage: (accountId: string) => ({ accountId, balanceCu: state.balance, stale: false }),
    runWslScript, runPatchScript: patch, switchAccount, orphanReapGraceMs: 0, onChange: vi.fn(),
  } as unknown as ProvisionerDeps);
  const allocations = () => runWslScript.mock.calls.filter(([, command]) => !command.includes('STELAXIS_STATE_EP:'));
  return { p, allocations, patch, switchAccount, state, cooldowns };
}

afterEach(() => { vi.useRealTimers(); });

describe('persisted per-tier capacity and allocation budgets', () => {
  it('denies a bound 503 tier after restart before setup, without blocking other accounts, tiers or expiry', async () => {
    let saved: AccountCooldownEntry[] = [];
    const first = new AccountCooldownTracker({write: records => { saved = structuredClone(records); }});
    first.markCooldown('fixture-b', '503_exhausted', Date.now(), 'fixture', 'L4');
    const lock = first.markCooldown(account.id, '503_exhausted', Date.now(), 'fixture', 'H100');
    const h = harness(new AccountCooldownTracker({read: () => saved}));
    expect(await h.p.validateStartPreconditions(bound)).toMatchObject({ok:false, status:409, error:expect.stringContaining('503')});
    await expect(h.p.acquire(bound, vi.fn())).rejects.toThrow(/503/);
    expect(h.patch).not.toHaveBeenCalled();
    expect(h.switchAccount).not.toHaveBeenCalled();
    expect(h.allocations()).toHaveLength(0);
    expect(await h.p.validateStartPreconditions({...bound,hardware:'L4'})).toEqual({ok:true});
    vi.useFakeTimers();
    vi.setSystemTime(lock.untilMs);
    expect(await h.p.validateStartPreconditions(bound)).toEqual({ok:true});
  });

  it('skips a cooling approved fallback without upgrading, changing account or exceeding the attempt limit', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.cooldowns.markCooldown(account.id, '503_exhausted', Date.now(), 'fixture', 'A100');
    const tiers: string[] = [];
    const outcome = h.p.acquire({...bound, fallbackTiers:['A100','L4'], maxAttempts:2, retryIntervalSec:5},
      e => { if(e.stage === 'allocating') tiers.push(e.message); }).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await outcome).toBeInstanceOf(Error);
    expect(tiers).toEqual([expect.stringContaining('H100'), expect.stringContaining('L4')]);
    expect(h.allocations()).toHaveLength(2);
    expect(h.switchAccount).not.toHaveBeenCalled();
    expect(h.cooldowns.getCooldown(account.id, Date.now(), 'A100')?.consecutive).toBe(1);
  });

  it('lets only the very same task retry its own 503 without extending the timer on every attempt', async () => {
    vi.useFakeTimers();
    const h = harness();
    const outcome = h.p.acquire({...bound,maxAttempts:3,retryIntervalSec:5},vi.fn()).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.allocations()).toHaveLength(1);
    await expect(h.p.acquire({...bound,sessionName:'other-job'},vi.fn())).rejects.toThrow(/503/);
    const expires = h.cooldowns.getCooldown(account.id, Date.now(), 'H100')?.untilMs;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await outcome).toBeInstanceOf(Error);
    expect(h.allocations()).toHaveLength(3);
    expect(h.cooldowns.getCooldown(account.id, Date.now(), 'H100')).toMatchObject({untilMs:expires,consecutive:1});
  });

  it.each(['412_limit','429_rate','auth_invalid','503_exhausted'] as const)('rejects a later %s during internal backoff', async kind => {
    const tracker = new AccountCooldownTracker();
    const gate = new CapacityWindow(tracker);
    const failed = vi.fn(async () => ({ok:false,is503:true}));
    await gate.attempt(account.id,'L4',failed);
    tracker.markCooldown(account.id,kind,Date.now()+1,'other','L4');
    await expect(gate.attempt(account.id,'L4',failed)).rejects.toThrow(/冷却期|授权/);
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it('checks for a newly imposed cooldown at dispatch even after setup passed', async () => {
    const h = harness();
    h.state.onRead = () => { h.cooldowns.markCooldown(account.id,'503_exhausted',Date.now(),'other','H100'); };
    await expect(h.p.acquire(bound,vi.fn())).rejects.toThrow(/503/);
    expect(h.allocations()).toHaveLength(0);
  });

  it('accepts an exact free balance while rejecting the reserve itself and a newly reduced balance', async () => {
    const h = harness();
    const request = {...bound,estimatedCu:10,autoRetry:false};
    h.state.balance = 15;
    expect(await h.p.validateStartPreconditions(request)).toEqual({ok:true});
    expect(selectBestAccount({accounts:[{id:account.id,balanceCu:15,activeSessions:0}],minBalanceCu:5,
      estimatedCu:10,maxConcurrentPerAccount:1}).accountId).toBe(account.id);
    h.state.onRead = () => { h.state.balance = 14.98; };
    await expect(h.p.acquire(request,vi.fn())).rejects.toThrow(/余额/);
    expect(h.allocations()).toHaveLength(0);
    h.state.balance = 5;
    expect((await h.p.validateStartPreconditions(bound)).ok).toBe(false);
    h.state.balance = 15;
    h.state.onRead = () => {};
    await expect(h.p.acquire(request,vi.fn())).rejects.toThrow();
    expect(h.allocations()).toHaveLength(1);
  });

  it('keeps a tier lock out of global cooldown and exposes offline provider quotes without an account', async () => {
    const tracker = new AccountCooldownTracker();
    const entry = tracker.markCooldown(account.id,'503_exhausted',Date.now(),'fixture','H100');
    const view = new DriverOverview({
      providerId, getEnvironment: async () => ({wslOk:true,cliOk:true}),
      getSlotStatus: async () => ({ok:true,keyringAvailable:true}), listTunnels: () => [],
      refreshUsage: async () => ({accounts:[{...account,label:'fixture',active:true,balanceCu:10}],sessions:[],sessionsFresh:true}),
    } as unknown as ConstructorParameters<typeof DriverOverview>[0], tracker);
    const row = (await view.get(true)).accounts[0]!;
    expect(row.cooldownUntilMs).toBeUndefined();
    expect(row.cooldownByTier).toEqual({H100:entry.untilMs});
    const p = createColabComputeProvider({pluginId:providerId} as unknown as PluginContext,{} as ColabDriver);
    expect(p.getReferenceRateCuPerHour?.('L4')).toBe(1.54);
    expect(p.getReferenceRateCuPerHour?.('A100',false,81920)).toBe(13.1);
    expect(p.getReferenceRateCuPerHour?.('A100')).toBe(9.59);
    expect(p.getReferenceRateCuPerHour?.('unlisted' as GpuTier)).toBeNull();
  });
});
