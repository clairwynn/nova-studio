import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ComputeConfirmedRelease } from '@stelaxis/plugin-sdk';
import { describe, expect, it, vi } from 'vitest';
import { SlotLock, type AccountStore } from '../src/accountStore.js';
import { ColabCostGuard, type CostGuardDeps } from '../src/costGuard.js';
import { ColabLedgerStore } from '../src/ledger.js';
import { UsageTracker } from '../src/usageTracker.js';
import { WslColabDriver } from '../src/driver.js';
import { createColabComputeProvider } from '../src/server.js';
import type { EnvironmentReport } from '../src/wslHost.js';

const start = Date.parse('2026-12-27T08:22:00.000Z');
const session: ComputeConfirmedRelease['session'] = {
  id: 'offline-l4', name: 'offline-l4', providerId: 'test.compute', accountId: 'account-b', endpoint: 'm-s-original',
  status: 'running', hardware: 'L4', startedAt: new Date(start).toISOString(), gpuName: 'NVIDIA L4',
};

async function withLedger(exercise: (ledger: ColabLedgerStore, dir: string) => Promise<void>) {
  const parent = fs.realpathSync(os.tmpdir());
  const prefix = 'stelaxis-p20-colab-stop-';
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  try {
    await exercise(new ColabLedgerStore(dir), dir);
  } finally {
    const real = fs.realpathSync(dir);
    if (path.dirname(real) === parent && path.basename(real).startsWith(prefix)) fs.rmSync(real, { recursive: true, force: true });
  }
}

function seed(ledger: ColabLedgerStore, endpoint = session.endpoint) {
  ledger.upsertManaged({
    name: session.name, endpoint, accountId: session.accountId, startedAtMs: start,
    hardware: 'L4', gpuName: 'NVIDIA L4', highMem: false, driveMounted: false,
    policy: { maxRuntimeSec: null, idleTimeoutSec: null, maxSpendCu: null, minBalanceCu: null, winddownGraceSec: 30 },
    autoStopAtMs: null, watchdogArmed: false, estimatedSpendCu: 0, lastSpendTickMs: start, guardWarnings: [],
  });
}

describe('Colab confirmed account and endpoint boundary', () => {
  it.each(['valid', 'switched', 'replaced', 'expired', 'cancelled'] as const)(
    'handles %s at the final helper dispatch without falling back to names',
    async (mode) => {
      await withLedger(async (ledger) => {
        seed(ledger);
        const events: { operation: string; args: string[] }[] = [];
        const changed = new AbortController();
        let activeId = 'account-a';
        const expectedActiveAccountId = activeId;
        let now = Date.now();
        const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
        const closeTunnelsForSession = vi.fn(async () => {});
        const dispatch = vi.fn(async (operation: string, args: string[], _input: unknown, _timeout: number,
          guard: { check: () => boolean; onDispatch: () => void }) => {
          if (mode === 'switched') activeId = 'account-c';
          if (mode === 'replaced') {
            ledger.markEnded(session.endpoint, 'vanished', session.accountId);
            seed(ledger, 'm-s-replacement');
          }
          if (mode === 'cancelled') changed.abort();
          if (mode === 'expired') now += 10_000;
          if (!guard.check()) return { ok: false, error: { kind: 'compute_session_changed' } };
          guard.onDispatch();
          events.push({ operation, args });
          return { ok: true };
        });
        const accounts = {
          slotLock: new SlotLock(), getActiveAccountId: () => activeId, isOAuthInProgress: () => false,
          listSaved: () => [{ id: session.accountId }], callHelper: dispatch,
        } as unknown as AccountStore;
        const guard = new ColabCostGuard({ ledger, accounts, closeTunnelsForSession } as unknown as CostGuardDeps);
        try {
          const deadlineMs = now + 8000;
          const stopping = guard.stopConfirmedSession({ session, expectedActiveAccountId, deadlineMs, signal: changed.signal });
          if (mode === 'valid') {
            await stopping;
            expect(events).toEqual([{
              operation: 'unassign-confirmed', args: ['account-b', 'm-s-original', 'L4', 'account-a', String(deadlineMs)],
            }]);
            expect(ledger.listRecentlyEnded()).toMatchObject([{ endpoint: 'm-s-original', accountId: 'account-b' }]);
          } else {
            await expect(stopping).rejects.toMatchObject({ code: 'compute_session_changed' });
            expect(events).toEqual([]);
            expect(ledger.listRecentlyEnded().some((item) => item.reason === 'user')).toBe(false);
            if (mode === 'replaced') expect(ledger.listManaged()).toMatchObject([{ endpoint: 'm-s-replacement' }]);
          }
          expect(closeTunnelsForSession).not.toHaveBeenCalled();
        } finally { nowSpy.mockRestore(); }
      });
    },
  );

  it('declines protected hardware and unknown ownership before entering dispatch', async () => {
    await withLedger(async (ledger) => {
      seed(ledger);
      const dispatch = vi.fn();
      const accounts = {
        slotLock: new SlotLock(), getActiveAccountId: () => 'account-a', isOAuthInProgress: () => false,
        listSaved: () => [{ id: session.accountId }], callHelper: dispatch,
      } as unknown as AccountStore;
      const guard = new ColabCostGuard({ ledger, accounts } as unknown as CostGuardDeps);
      for (const delta of [{ hardware: 'G4' }, { gpuName: 'RTX PRO 6000' }, { reused: true }, { unmanaged: true }, { endpoint: 'm-s-unknown' }]) {
        await expect(guard.stopConfirmedSession({
          session: { ...session, ...delta }, expectedActiveAccountId: 'account-a',
          deadlineMs: Date.now() + 8000, signal: new AbortController().signal,
        })).rejects.toMatchObject({ code: 'compute_session_changed' });
      }
      expect(dispatch).not.toHaveBeenCalled();
    });
  });
});

describe('Colab per-request completeness', () => {
  it('accepts a verified empty local setup and denies malformed or nonempty state even with a live connection', async () => {
    await withLedger(async (ledger, dir) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const driver = new WslColabDriver({
        providerId: 'test.compute', pluginRootDir: dir, dataDir: dir,
        getDistro: () => '', getColabPath: () => '', getPythonPath: () => '', onChanged: () => {}, onNotify: () => {},
      });
      const environment = vi.spyOn(driver, 'getEnvironment').mockResolvedValue({ wslOk: true, cliOk: true } as EnvironmentReport);
      const keyring = vi.spyOn(driver, 'getSlotStatus').mockResolvedValue({
        ok: true, keyringAvailable: true, hasToken: false, activeAccountId: null, slotEmail: null,
        unadoptedEmail: null, recoveredPendingAdd: false, legacyTokenPresent: false,
      });
      const provider = createColabComputeProvider({
        pluginId: 'test.compute', events: { emit: () => {}, on: () => ({ dispose: () => {} }) },
      }, driver);
      try {
        expect(await provider.getOverview({ bypassCache: true })).toMatchObject({
          connected: false, canMutate: false, accounts: [], sessions: [], sessionsFresh: true,
        });
        expect(environment).not.toHaveBeenCalled();
        const accountsFile = path.join(dir, 'accounts.json');
        const ledgerFile = path.join(dir, 'ledger.json');
        const fallback = { connected: true, accounts: [], sessions: [], sessionsFresh: false };
        fs.writeFileSync(accountsFile, 'malformed');
        expect(await provider.getOverview({ bypassCache: true })).toMatchObject(fallback);
        fs.writeFileSync(accountsFile, '{"version":2,"accounts":[]}');
        expect(await provider.getOverview({ bypassCache: true })).toMatchObject(fallback);
        fs.writeFileSync(accountsFile, '{"version":1,"accounts":[]}');
        fs.writeFileSync(ledgerFile, 'malformed');
        expect(await provider.getOverview({ bypassCache: true })).toMatchObject(fallback);
        seed(ledger);
        expect(await provider.getOverview({ bypassCache: true })).toMatchObject(fallback);
        fs.writeFileSync(ledgerFile, '{"version":1,"managed":[],"pendingAllocations":[]}');
        expect(await provider.getOverview({ bypassCache: true })).toMatchObject({ connected: false, sessions: [], sessionsFresh: true });
        expect(environment).toHaveBeenCalledTimes(4);
        expect(keyring).toHaveBeenCalledTimes(4);
      } finally {
        await driver.dispose();
        vi.useRealTimers();
      }
    });
  });


  it('preserves old visible rows but never certifies a partial, failed, or OAuth refresh', async () => {
    await withLedger(async (ledger) => {
      const live = ['account-a', 'account-b'].map((id) => ({
        id, ok: true, assignments: [{ endpoint: 'ep-' + id, accelerator: 'L4', variant: '', shape: 'STD', proxy_host: null }],
      }));
      let reply: unknown = { ok: false };
      let oauth = false;
      const accounts = {
        getActiveAccountId: () => 'account-a', isOAuthInProgress: () => oauth,
        listSaved: () => live.map(({ id }) => ({ id })),
        callHelper: async (op: string) => op === 'assignments' ? reply : { ok: false },
      } as unknown as AccountStore;
      const tracker = new UsageTracker(accounts, ledger, 'test.compute', () => {});
      try {
        expect(await tracker.refreshAll(true)).toMatchObject({ sessions: [], sessionsFresh: false });
        reply = { ok: true, data: { accounts: live } };
        expect(await tracker.refreshAll(true)).toMatchObject({
          sessions: [{ accountId: 'account-a' }, { accountId: 'account-b' }], sessionsFresh: true,
        });
        for (const rows of [[live[0]], [live[0], { id: 'account-b', ok: false }], [live[0], live[0]]]) {
          reply = { ok: true, data: { accounts: rows } };
          expect(await tracker.refreshAll(true)).toMatchObject({
            sessions: [{ accountId: 'account-a' }, { accountId: 'account-b' }], sessionsFresh: false,
          });
        }
        oauth = true;
        expect(await tracker.refreshAll(true)).toMatchObject({
          sessions: [{ accountId: 'account-a' }, { accountId: 'account-b' }], sessionsFresh: false,
        });
      } finally { tracker.dispose(); }
    });
  });
});
