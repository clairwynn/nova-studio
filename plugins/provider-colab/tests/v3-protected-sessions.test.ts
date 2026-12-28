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
        assignment: { endpoint, accelerator: evidence === 'assignment' ? 'G4' : 'L4', variant: 'GPU', shape: 'STD' },
        minVramMib: evidence === 'mismatch' ? 200000 : 2000,
        execRunner: { deployWatchdog: h.deployWatchdog, runDirectPython: async () => ({
          ok: true, stdout: 'STELAXIS_GPU:' + (evidence === 'probe' || evidence === 'mismatch' ? 'RTX PRO 6000' : 'NVIDIA L4') + ', 97500',
        }) },
      } as unknown as PostAllocContext;
      if (evidence === 'mismatch') {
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
});
