import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ComputeAccount } from '@stelaxis/plugin-sdk';
import type { AccountStore } from '../src/accountStore.js';
import { accountState, balanceText, poolState, sumAccountValues, USAGE_STALE_AFTER_MS } from '../src/balances.js';
import { selectBestAccount } from '../src/accountRouter.js';
import { UsageTracker, type AccountUsageSnapshot } from '../src/usageTracker.js';
import { applyUsageResponse, readUsageWithRetry, usageAt } from '../src/usageBalances.js';
import { evaluateAccountPreAlloc } from '../src/provisionerGuards.js';
import { dispatchWslAllocScript } from '../src/provisionerOps.js';
import type { ColabLedgerStore, ManagedSessionRecord } from '../src/ledger.js';
import { evaluateSessionCostGuard } from '../src/costGuard.js';

const now = Date.now();
const id = 'offline-a';
const valid = { id, ok: true, balance: 45, rate: 1.5, assignments: 1 };
const threshold = { accountId: id, effectiveMinBalanceCu: 3, activeSessionsCount: 0, maxConcurrentSessions: 3, cooldownActive: false };
const owner: ComputeAccount = { id, label: '模拟', active: true, balanceCu: 0, usageUpdatedAt: now };
const session = {
  accountId: id, hardware: 'L4', autoStopAtMs: null, estimatedSpendCu: 0,
  policy: { minBalanceCu: 3, maxSpendCu: null },
} as ManagedSessionRecord;

describe('account-scoped CU and balance guards', () => {
  it('does not submit if a fresh preflight became stale while queued', async () => {
    const execWsl = vi.fn();
    const accounts = {
      getActiveAccountId: () => id, slotLock: { acquireRead: async (fn: () => Promise<unknown>) => fn() },
    } as unknown as AccountStore;
    await expect(dispatchWslAllocScript({
      accounts, activeId: id, expectedAccountId: id, distro: 'mock', cmd: '', signal: new AbortController().signal,
      execWsl, readBalance: () => null, effectiveMinBalanceCu: 1,
    })).rejects.toThrow(/派发前余额/);
    expect(execWsl).not.toHaveBeenCalled();

    // Proactive single refresh recovers a stale balance before dispatch
    let refreshed = false;
    const execOk = vi.fn(async () => ({ ok: true, exitCode: 0, stdout: 'ok', stderr: '' }));
    const refreshBalance = vi.fn(async () => { refreshed = true; });
    const disp = await dispatchWslAllocScript({
      accounts, activeId: id, expectedAccountId: id, distro: 'mock', cmd: 'echo ok', signal: new AbortController().signal,
      execWsl: execOk, refreshBalance,
      readBalance: () => refreshed
        ? { accountId: id, balanceCu: 20, burnRateCuPerHour: 1.5, assignmentsCount: 0, etaHours: 10, updatedAt: now, stale: false, history: [] }
        : { accountId: id, balanceCu: null, burnRateCuPerHour: null, assignmentsCount: 0, etaHours: null, updatedAt: now - USAGE_STALE_AFTER_MS, stale: true, history: [] },
      effectiveMinBalanceCu: 5,
    });
    expect(disp).toMatchObject({ status: 'dispatched', ok: true });
    expect(refreshBalance).toHaveBeenCalledTimes(1);
    expect(execOk).toHaveBeenCalledTimes(1);

    // Per-account transient timeout retries once without wiping balance
    const rowRetry = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, data: { accounts: [{ id, ok: false, error: { kind: 'timeout' } }] } })
      .mockResolvedValueOnce({ ok: true as const, data: { accounts: [valid] } });
    const recovered = await readUsageWithRetry(rowRetry);
    expect(rowRetry).toHaveBeenCalledTimes(2);
    expect(recovered).toMatchObject({ ok: true, data: { accounts: [valid] } });
  });
  it('keeps zero, missing, and expired balances distinct across aggregate and display', () => {
    for (const [value, text] of [[0, '0.0 CU'], [null, '未知'], [0.01, '<0.1 CU']] as const) {
      const acct = { ...owner, balanceCu: value, usageUpdatedAt: value === null ? null : now };
      expect(balanceText(acct.balanceCu, accountState(acct, now))).toBe(text);
    }
    const expired = { ...owner, id: 'old', usageStale: true, balanceCu: 35 };
    expect(balanceText(expired.balanceCu, accountState(expired, now))).toBe('已过期');
    expect(poolState([owner, expired], now)).toBe('expired');
    expect(sumAccountValues([owner, expired], 'balanceCu')).toBeNull();
    expect(sumAccountValues([owner, owner], 'balanceCu')).toBeNull();
    expect(sumAccountValues([owner], 'balanceCu')).toBe(0);
  });

  it('rejects missing, duplicate, stale, wrong-account and malformed refreshes without passing old data through', () => {
    for (const accounts of [
      [], [null], [{ ...valid, id: 'not-requested' }], [valid, valid],
      [{ ...valid, stale: true }], [{ ...valid, error: { code: 'bad' } }], [{ ...valid, ok: false }],
      ...[null, undefined, true, '10', -1, Infinity, NaN].map((balance) => [{ ...valid, balance }]),
    ]) {
      const cache = new Map<string, AccountUsageSnapshot>();
      applyUsageResponse(cache, [id], { ok: true, data: { accounts: [valid] } }, now);
      expect(cache.get(id)?.balanceCu).toBe(45);
      applyUsageResponse(cache, [id], { ok: true, data: { accounts } }, now + 1);
      const usage = cache.get(id)!;
      expect(usage).toMatchObject({ balanceCu: null, burnRateCuPerHour: null, updatedAt: now, stale: true });
      expect(usage.history).toHaveLength(1);
      expect(evaluateAccountPreAlloc({ ...threshold, usage }).ok).toBe(false);
      expect(evaluateSessionCostGuard({ session, usage, nowMs: now + 2 }).shouldStop).toBe(false);
      expect(selectBestAccount({ accounts: [{ id, balanceCu: usage.balanceCu, activeSessions: 0 }],
        minBalanceCu: 0, maxConcurrentPerAccount: 3 }).accountId).toBeNull();
    }
  });

  it('treats a fresh verified zero as zero and expires both the freshness and numerical value', () => {
    const data = { accounts: [{ ...valid, balance: 0 }] };
    const cache = new Map<string, AccountUsageSnapshot>();
    applyUsageResponse(cache, [id], { ok: true, data }, now);
    const usage = cache.get(id)!;
    expect(usage.stale).toBe(false);
    expect(usage.balanceCu).toBe(0);
    expect(evaluateAccountPreAlloc({ ...threshold, usage })).toMatchObject({ ok: false, error: expect.stringContaining('保底') });
    expect(evaluateSessionCostGuard({ session, usage, nowMs: now }).shouldStop).toBe(true);
    expect(evaluateSessionCostGuard({ session, usage: { ...usage, accountId: 'other' }, nowMs: now }).shouldStop).toBe(false);
    expect(evaluateAccountPreAlloc({ ...threshold, usage: { ...usage, accountId: 'other', balanceCu: 100 } }).ok).toBe(false);
    expect(usageAt(usage, now + USAGE_STALE_AFTER_MS)).toMatchObject({ stale: true, balanceCu: null });
    expect(evaluateSessionCostGuard({ session, usage, nowMs: now + USAGE_STALE_AFTER_MS }).shouldStop).toBe(false);
  });

  it('clears stale usage on helper failures, identity switches and OAuth while keeping old values out of the view', async () => {
    let switched = false;
    let oauth = false;
    const helper = vi.fn(async (op: string) => {
      if (op === 'usage') return { ok: true, data: { accounts: [valid] } };
      return { ok: false };
    });
    const accounts = {
      listSaved: () => [{ id, email: 'example.invalid' }], getActiveAccountId: () => switched ? 'another' : id,
      isOAuthInProgress: () => oauth, callHelper: helper,
    } as unknown as AccountStore;
    const ledger = { listManaged: () => [], getDefaults: () => ({ usagePollIdleSec: 120 }) } as unknown as ColabLedgerStore;
    const tracker = new UsageTracker(accounts, ledger, 'mock', () => {});
    try {
      expect(tracker.buildAccountsAndSessions().accounts[0]).toMatchObject({ stale: true, usageStale: true, balanceCu: null });
      expect((await tracker.refreshAll(true)).accounts[0]?.balanceCu).toBe(45);
      const normalHelper = helper.getMockImplementation()!;
      let usageFailures = 2;
      helper.mockImplementation(async (...args) => {
        if (args[0] === 'usage' && usageFailures > 0) {
          usageFailures -= 1;
          throw new Error('offline');
        }
        return normalHelper(...args);
      });
      expect((await tracker.refreshAll(true)).accounts[0]).toMatchObject({ balanceCu: null, stale: true });
      await tracker.refreshAll(true);
      helper.mockImplementationOnce(async () => { switched = true; return { ok: true, data: { accounts: [valid] } }; });
      expect((await tracker.refreshAll(true)).accounts[0]?.balanceCu).toBeNull();
      switched = false;
      await tracker.refreshAll(true);
      oauth = true;
      expect((await tracker.refreshAll(true)).accounts[0]?.balanceCu).toBeNull();
    } finally { tracker.dispose(); }
  });

  it('checks the Python parser and cancellation during a timer retry, with external calls disabled', () => {
    const python = process.platform === 'win32' ? 'python.exe' : 'python3';
    const result = spawnSync(python, ['-I', '-B', '-S', path.join(__dirname, 'fixtures/usage_and_timer.py')],
      { timeout: 10_000, encoding: 'utf8' });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('offline checks passed');
  });
});
