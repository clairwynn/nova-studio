import { describe, expect, it, vi } from 'vitest';
import type { ComputeOverview, ComputeSession, PluginContext, PluginRouteDefinition, PortForwardInfo } from '@stelaxis/plugin-sdk';
import { WslColabDriver } from '../src/driver.js';
import { DEFAULT_COLAB_SETTINGS } from '../src/ledger.js';
import { ColabProvisioner, type ProvisionerDeps } from '../src/provisioner.js';
import { registerCoreAndAccountRoutes } from '../src/serverRoutes.js';

const providerId = 'offline.provider';
const saved = ['alpha', 'beta'].map(id => ({ id, email: id + '@example.invalid', createdAt: 1, updatedAt: 1 }));
const session: ComputeSession = {
  id: 's', name: 's', endpoint: 'ep', accountId: 'alpha', providerId, hardware: 'L4', status: 'running',
};
const tunnel: PortForwardInfo = {
  id: 'tun', accountId: 'alpha', localPort: 8220, remotePort: 8188, sessionName: 's', url: 'http://127.0.0.1:8220',
};

function fixture() {
  const state = {
    active: 'alpha' as string | null, sessions: [] as ComputeSession[], tunnels: [] as PortForwardInfo[],
    pending: [] as { accountId: string }[], hold: undefined as ComputeSession['releaseHold'], locked: false,
    enteringLock: () => {}, post: (_view: ComputeOverview) => {}, receipt: 'beta',
    slot: {} as { activeAccountId?: string; slotEmail?: string; hasToken?: boolean },
  };
  const listSaved = () => saved.map(a => ({ ...a }));
  const onChanged = vi.fn();
  const closeAll = vi.fn(async () => { state.tunnels = []; });
  const switchAccount = vi.fn(async (id: string, before: () => Promise<void>) => {
    state.enteringLock();
    await before();
    state.active = id;
    return listSaved().find(a => a.id === state.receipt)!;
  });
  const getOverview = vi.fn(async (fresh: boolean): Promise<ComputeOverview> => {
    const snapshot: ComputeOverview = {
      providerId, connected: true, canMutate: !!state.active, sessionsFresh: fresh === true,
      activeAccountId: state.active ?? undefined, activeAccountEmail: saved.find(a => a.id === state.active)?.email,
      accounts: saved.map(a => ({ ...a, label: a.id, active: a.id === state.active, balanceCu: 30, usageStale: false })),
      sessions: [...state.sessions], forwards: [...state.tunnels],
    };
    if (state.active === 'beta') state.post(snapshot);
    return snapshot;
  });
  const accounts = {
    listSaved, switchAccount, getActiveAccountId: () => state.active, isOAuthInProgress: () => false,
  };
  const ledger = { getDefaults: () => DEFAULT_COLAB_SETTINGS, listManaged: () => [] };
  // Use the real methods with only in-memory dependencies. Do not start WSL or the polling loop.
  const driver: WslColabDriver = Object.create(WslColabDriver.prototype);
  Object.assign(driver, {
    accounts, ledger, getOverview, overview: { clear: vi.fn() }, listPendingAllocations: () => state.pending,
    getCachedSlotStatus: () => ({
      ok: true, keyringAvailable: true, hasToken: !!state.active, activeAccountId: state.active,
      slotEmail: saved.find(a => a.id === state.active)?.email ?? null, ...state.slot,
    }),
    tunnels: { list: () => [...state.tunnels], closeAll },
    usage: { buildAccountsAndSessions: () => ({ sessions: [...state.sessions] }) },
    opts: { providerId, onChanged, getSessionReleaseHold: () => state.hold, getSessionLockOwner: () => state.locked ? {} : null },
    selectBestAccountForTier: () => ({ accountId: 'beta', switched: true, reason: 'ok' }),
  });
  const routes = new Map<string, PluginRouteDefinition>();
  registerCoreAndAccountRoutes({
    registerRoute: (def: PluginRouteDefinition) => routes.set(def.path, def),
  } as unknown as PluginContext, driver);
  const post = (path: string, body: unknown) => routes.get(path)!.handler({
    method: 'POST', path, body, params: {}, query: {}, headers: {}, signal: new AbortController().signal,
  });
  return { driver, state, closeAll, switchAccount, onChanged, getOverview, post, accounts, ledger };
}

describe('account switch receipts', () => {
  it('keeps previews read-only, checks both snapshots, and avoids closing a tunnel on a no-op', async () => {
    const h = fixture();
    expect(await h.driver.autoSelectAccount({ dryRun: true })).toMatchObject({ ok: true, switched: false });
    expect(h.getOverview).not.toHaveBeenCalled();
    h.state.tunnels = [tunnel];
    await h.driver.switchAccount('alpha');
    expect(h.closeAll).not.toHaveBeenCalled();
    expect(h.switchAccount).not.toHaveBeenCalled();
    h.getOverview.mockClear();
    expect(await h.driver.autoSelectAccount({})).toMatchObject({ status: 409, switched: false });
    expect(h.closeAll).not.toHaveBeenCalled();
    h.getOverview.mockClear();
    expect(await h.driver.autoSelectAccount({ allowCloseTunnels: true })).toMatchObject({ ok: true, switched: true, accountId: 'beta' });
    expect(h.getOverview.mock.calls).toEqual([[true], [true]]);
    expect(h.closeAll).toHaveBeenCalledTimes(1);
    expect(h.onChanged).toHaveBeenCalledTimes(1);
  });

  it('supports activation from an empty slot and manual account selection', async () => {
    const h = fixture();
    h.state.active = null;
    expect((await h.post('/switch-account', { accountId: 'beta' })).body).toMatchObject({ ok: true, account: { id: 'beta' } });
    expect(h.getOverview.mock.calls).toEqual([[true], [true]]);
  });

  it.each([
    { hardware: 'G4' }, { gpuName: 'NVIDIA RTX PRO 6000 Blackwell' }, { reused: true }, { unmanaged: true },
    { releaseHold: 'paused' as const }, { releaseHold: 'pending' as const },
  ])('preserves the outgoing protected session and tunnel %j', async patch => {
    const h = fixture();
    h.state.sessions = [{ ...session, ...patch }];
    h.state.tunnels = [tunnel];
    expect(await h.post('/switch-account', { accountId: 'beta' })).toMatchObject({ status: 409, body: { ok: false, switched: false } });
    expect(h.closeAll).not.toHaveBeenCalled();
    expect(h.switchAccount).not.toHaveBeenCalled();
  });

  it.each(['tunnel', 'lock', 'hold', 'pending', 'account', 'new G4'])('checks again under the slot lock when %s changes', async change => {
    const h = fixture();
    h.state.sessions = [session];
    h.state.enteringLock = () => {
      if (change === 'tunnel') h.state.tunnels.push(tunnel);
      if (change === 'lock') h.state.locked = true;
      if (change === 'hold') h.state.hold = 'unarchived';
      if (change === 'pending') h.state.pending.push({ accountId: 'beta' });
      if (change === 'account') h.state.active = null;
      if (change === 'new G4') h.state.sessions.push({ ...session, endpoint: 'ep2', hardware: 'G4' });
    };
    expect(await h.driver.autoSelectAccount()).toMatchObject({ ok: false, status: 409, switched: false });
    expect(h.state.active).not.toBe('beta');
    expect(h.closeAll).not.toHaveBeenCalled();
  });

  it.each(['exception', 'sessions', 'balance', 'active', 'slot', 'email', 'duplicate', 'receipt', 'pending', 'lost token'])(
    'reports an unverified switch instead of success or rollback after %s', async change => {
      const h = fixture();
      h.state.post = view => {
        if (change === 'exception') throw new Error('private diagnostic');
        if (change === 'sessions') view.sessionsFresh = false;
        if (change === 'balance') view.accounts[1]!.balanceCu = null;
        if (change === 'active') view.activeAccountId = 'alpha';
        if (change === 'slot') h.state.slot.activeAccountId = 'alpha';
        if (change === 'email') h.state.slot.slotEmail = 'alpha@example.invalid';
        if (change === 'duplicate') view.accounts.push({ ...view.accounts[1]!, active: false });
        if (change === 'pending') h.state.pending.push({ accountId: 'beta' });
        if (change === 'lost token') h.state.slot.hasToken = false;
      };
      if (change === 'receipt') h.state.receipt = 'alpha';
      const res = change === 'exception'
        ? await h.post('/switch-account', { accountId: 'beta' })
        : await h.post('/accounts/auto-select', {});
      expect(res).toMatchObject({ status: 409, body: { ok: false, switched: true, accountId: null, error: expect.stringContaining('账号已切换') } });
      expect(JSON.stringify(res.body)).not.toContain('private diagnostic');
      expect(h.state.active).toBe('beta');
      expect(h.switchAccount).toHaveBeenCalledTimes(1);
      expect(h.onChanged).toHaveBeenCalledTimes(1);
    },
  );

  it('ends the actual provisioner path before patching or allocating when refresh fails after rotation', async () => {
    const h = fixture();
    h.state.post = () => { throw new Error('refresh interrupted'); };
    const stop = vi.fn(async () => { throw new Error('must not dispatch'); });
    const p = new ColabProvisioner({
      providerId, accounts: h.accounts, ledger: h.ledger, getDistro: () => 'offline', getColabPath: () => '',
      getAccountUsage: (id: string) => ({ accountId: id, stale: false, balanceCu: id === 'alpha' ? 0 : 30 }),
      selectBestAccount: () => ({ accountId: 'beta', switched: true, reason: 'ok' }),
      switchAccount: (id: string) => h.driver.switchAccount(id, {}),
      runPatchScript: stop, runWslScript: stop, onChange: vi.fn(), onStopSession: stop,
    } as unknown as ProvisionerDeps);
    await expect(p.acquire({ hardware: 'L4', autoSwitchAccount: true, minBalanceCu: 1 }, vi.fn())).rejects.toThrow(/账号已切换/);
    expect(stop).not.toHaveBeenCalled();
    expect(p.listActiveTasks()).toEqual([]);
  });
});
