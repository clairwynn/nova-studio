import { expect, it, vi } from 'vitest';
import { rollbackStartup, type ComputeProvider, type ComputeSession, type PluginContext } from '../src/index.js';

const session: ComputeSession = {
  name: 'vm', id: 'vm', endpoint: 'vm-1', startedAt: 't0', providerId: 'local', accountId: 'owner',
  hardware: 'L4', status: 'running', reused: false,
};

async function attempt(patch: Partial<ComputeSession> = {}, locked = false, reuse = false, fresh = true, pending = false) {
  const release = vi.fn(), releaseConfirmedSession = vi.fn(async () => {});
  const ctx = {runs: { appendLog: vi.fn(), getSessionLockOwner: () => locked ? { ownerRunId: 'other' } : null },
    events: {emit: vi.fn()}} as unknown as PluginContext;
  const provider = {id:'local', release, releaseConfirmedSession, getOverview: async () => ({
    pendingAllocations: pending ? [{ accountId: session.accountId, sessionName: session.name, endpoint: null }] : [],
    connected:true, canMutate:true, sessionsFresh:fresh, activeAccountId:'owner', sessions:[{...session,...patch}],
  })} as unknown as ComputeProvider;
  const ok = await rollbackStartup(ctx, {provider, session, runId:'r', accountId:'owner', hardware:'L4', requestedReuse:reuse});
  expect(release).not.toHaveBeenCalled();
  expect(releaseConfirmedSession).toHaveBeenCalledTimes(ok ? 1 : 0);
  if (ok) expect(releaseConfirmedSession).toHaveBeenCalledWith(expect.objectContaining({session,expectedActiveAccountId:'owner'}));
  return ok;
}

it('rolls back a confirmed fresh session only and never falls back to release by name', async () => {
  expect(await attempt()).toBe(true);
  for (const patch of [{hardware:'G4'}, {gpuName:'RTX PRO 6000'}, {reused:true}, {unmanaged:true},
    {accountId:'moved'}, {startedAt:'replacement'}, {endpoint:'new'}, {name:'other'}]) {
    expect(await attempt(patch)).toBe(false);
  }
  expect(await attempt({}, true)).toBe(false);
  expect(await attempt({}, false, true)).toBe(false);
  expect(await attempt({}, false, false, false)).toBe(false);
  expect(await attempt({}, false, false, true, true)).toBe(false);
});
