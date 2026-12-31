import type { AccountStore } from '../src/accountStore.js';
import type { ColabExecRunner } from '../src/execRunner.js';
import { ColabLedgerStore } from '../src/ledger.js';
import { recordPendingAllocation } from '../src/pendingAllocStore.js';
import { resolvePendingAllocation } from '../src/pendingResolution.js';
import { finalizeAllocatedSession, type PostAllocContext } from '../src/provisionerPostAlloc.js';
import type { WslHostKeepalive } from '../src/wslHost.js';
import type { PluginContext, PluginRouteDefinition } from '@stelaxis/plugin-sdk';
import type { PassThrough } from 'node:stream';
import type { ColabDriver } from '../src/driverTypes.js';
import { registerExecStreamRoutes } from '../src/execStreamRoutes.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AccountCooldownTracker } from '../src/accountCooldown.js';
import { selectBestAccount } from '../src/accountRouter.js';
import { allowedFallbacks, capacityRetryMs } from '../src/allocationPolicy.js';
import { createColabComputeProvider } from '../src/computeProvider.js';
import { classifyAllocationError } from '../src/allocErrorClassify.js';
import { ColabProvisioner } from '../src/provisioner.js';
import { buildRoutingInputForAccounts } from '../src/provisionerGuards.js';
import { SlotLock } from '../src/slotLock.js';
import { DEFAULT_COLAB_SETTINGS } from '../src/ledgerDefaults.js';
import { defaultsToForm, enabledLimits, validateGuardForm } from '../src/ui/guardDefaultsForm.js';
import { runtimeMinutes, sessionVramOptions } from '../src/ui/sessionLimits.js';
import { defaultsWrite } from '../src/writeSchemas.js';
import { readUsageWithRetry } from '../src/usageBalances.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

it('persists scoped cooldowns and scope-specific recovery', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-colab-cooldown-fixture-'));
  dirs.push(folder);
  const file = path.join(folder, 'cooldown.json');
  const options = { file, now: () => 1000, exhausted503Ms: 100 };
  const tracker = new AccountCooldownTracker(options);
  tracker.markCooldown('fixture', '503_exhausted', 1000, 'capacity', 'H100');
  tracker.markCooldown('fixture', '503_exhausted', 1100, 'capacity', 'H100');
  const restarted = new AccountCooldownTracker(options);
  expect(restarted.getCooldownUntilMs('fixture', 1150, 'H100')).toBe(1300);
  expect(restarted.getCooldown('fixture', 1150, 'T4')).toBeNull();
  restarted.clearCooldown('fixture', 'H100');
  expect(new AccountCooldownTracker(options).getCooldown('fixture', 1150, 'H100')).toBeNull();
});

it('keeps custom memory bounds and fractional runtime minutes when opening a session', () => {
  for (const min of [0,1,22_000,22_501,22_528,39_000,40_960,70_000,76_800]) {
    const choices = sessionVramOptions(min);
    expect(choices.filter(choice => +choice.value === min)).toHaveLength(1);
    expect(choices.find(choice => choice.label === '22G')?.value).toBe('22528');
    expect(choices.find(choice => choice.label === '40G')?.value).toBe('40960');
    expect(choices.find(choice => choice.label === '70G')?.value).toBe('71680');
  }
  expect(sessionVramOptions(39_000)).toContainEqual({value:'39000',label:'39000 MiB'});
  for (const sec of [300,301,335,3599,86399,86400]) expect(Math.round(+runtimeMinutes(sec) * 60)).toBe(sec);
  expect(runtimeMinutes(null)).toBe('');
});

it('advertises the same offline fallback bounds enforced at allocation', () => {
  const defaults = {...DEFAULT_COLAB_SETTINGS, minVramMib:39_000};
  const provider = createColabComputeProvider({ pluginId: 'local-test' } as PluginContext,
    { getDefaults: () => defaults } as unknown as ColabDriver);
  expect(provider.defaultMinVramMib).toBe(39_000);
  defaults.minVramMib = 40_960;
  expect(provider.defaultMinVramMib).toBe(40_960);
  expect(provider.largerTierVramMib).toEqual({ A100: 81_920 });
  expect(provider.getReferenceRateCuPerHour?.('A100', false, 81_920)).toBe(13.1);
  const limits = provider.fallbackVramMib;
  expect(Object.isFrozen(limits)).toBe(true);
  expect(limits).toMatchObject({ A100: 40_000, L4: 22_500, T4: 15_000 });
  const request = { hardware: 'H100', fallbackTiers: ['A100', 'L4', 'T4'] } as const;
  expect(allowedFallbacks(request, 0)).toEqual(['A100', 'L4', 'T4']);
  expect(allowedFallbacks(request, 22_528)).toEqual(['A100']);
  expect(allowedFallbacks(request, 40_960)).toEqual([]);
  expect(allowedFallbacks(request, limits!.L4!)).toEqual(['A100', 'L4']);
  expect(allowedFallbacks(request, limits!.A100!)).toEqual(['A100']);
});

it('validates explicit fallback order and prevents concealed expensive or low-memory upgrades', () => {
  expect(allowedFallbacks({ hardware: 'H100', fallbackTiers: ['G4', 'A100', 'T4', 'L4'] }, 20_000)).toEqual(['A100', 'L4']);
  expect(allowedFallbacks({ hardware: 'L4', fallbackTiers: ['A100', 'G4', 'T4'] }, 20_000)).toEqual([]);
  expect(allowedFallbacks({ hardware: 'G4', fallbackTiers: ['H100', 'A100'] }, 1)).toEqual([]);
  expect(capacityRetryMs(5, 1, () => 0)).toBe(6000);
  expect(capacityRetryMs(5, 2, () => 1)).toBe(13000);
});

it('distinguishes capacity, rate, credential, explicit local refusal and uncertain dispatch', () => {
  expect(classifyAllocationError('HTTP 503 Service Unavailable')).toBe('capacity_503');
  expect(classifyAllocationError('HTTP 429 Too Many Requests')).toBe('rate_429');
  expect(classifyAllocationError('429 Too Many Requests')).toBe('rate_429');
  expect(classifyAllocationError('HTTP 403 Forbidden')).toBe('auth_reject');
  expect(classifyAllocationError('out of compute units')).toBe('quota_insufficient');
  expect(classifyAllocationError('HTTP 503 Service Unavailable', 78)).toBe('ambiguous_in_flight');
  expect(classifyAllocationError('ReadTimeout: read timed out')).toBe('ambiguous_in_flight');
  expect(classifyAllocationError('RemoteDisconnected: remote end closed')).toBe('ambiguous_in_flight');
  expect(classifyAllocationError('HTTP 502 Bad Gateway')).toBe('ambiguous_in_flight');
  for (const preHttp of ['keyring_unavailable', 'wsl_unavailable', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ProxyError: tunnel failed']) {
    expect(classifyAllocationError(preHttp), preHttp).toBe('local_pre_http');
  }
  expect(classifyAllocationError('bound allocation refused', 77)).toBe('local_pre_http');
});

it('only disables spending and runtime limits through explicit input', () => {
  const form = defaultsToForm(DEFAULT_COLAB_SETTINGS);
  const enabled = { ...enabledLimits(DEFAULT_COLAB_SETTINGS), maxSpendCu: true };
  expect(validateGuardForm({ ...form, maxSpendCu: '0' }, enabled).errors.maxSpendCu).toBeTruthy();
  expect(validateGuardForm({ ...form, maxRuntimeMin: '', maxSpendCu: 'invalid' }, enabled).errors)
    .toMatchObject({ maxRuntimeMin: expect.any(String), maxSpendCu: expect.any(String) });
  expect(validateGuardForm(form, { ...enabled, maxSpendCu: false }).payload.maxSpendCu).toBeNull();
  expect(defaultsWrite.safeParse({ maxSpendCu: 0 }).success).toBe(false);
  expect(defaultsWrite.safeParse({ maxSpendCu: null }).success).toBe(true);
});

it('retries a transient balance query once before invalidating the reading', async () => {
  const response = { ok: true as const, data: {} };
  const read = vi.fn().mockRejectedValueOnce(new Error('fixture network failure')).mockResolvedValueOnce(response);
  expect(await readUsageWithRetry(read)).toBe(response);
  expect(read).toHaveBeenCalledTimes(2);
});

it('keeps the original slot and credential recoverable until OAuth commit', () => {
  const fixture = fileURLToPath(new URL('./fixtures/oauth_add_lab.py', import.meta.url));
  const scripts = fileURLToPath(new URL('../scripts', import.meta.url));
  const output = spawnSync('python', ['-I', '-B', fixture, scripts], { encoding: 'utf8', timeout: 15_000 });
  expect(output.status, output.stderr || output.error?.message).toBe(0);
  expect(output.stdout).toContain('synthetic OAuth stage, rollback and commit passed');
});

it('streams output only for one authorized fixture command and consumes its ticket', async () => {
  const routes = new Map<string, PluginRouteDefinition>();
  const release = vi.fn();
  const ctx = {
    registerRoute: (route: PluginRouteDefinition) => { routes.set(route.path, route); },
    runs: { acquireSessionLock: () => ({ dispose: release }) },
  } as unknown as PluginContext;
  const session = { id: 'session', endpoint: 'fixture-endpoint', name: 'session', providerId: 'colab', accountId: 'fixture' };
  const exec: ColabDriver['exec'] = async (_record, _script, opts) => {
    opts?.onOutput?.('fixture output');
    return { ok: true, exitCode: 0, stdout: 'fixture output', stderr: '' };
  };
  const driver = {
    getOverview: async () => ({ sessionsFresh: true, sessions: [session], activeAccountId: 'fixture' }),
    exec: vi.fn(exec),
  } as unknown as ColabDriver;
  registerExecStreamRoutes(ctx, driver, new Map());
  const signal = new AbortController().signal;
  const request = { method: 'POST', path: '', params: {}, query: {}, headers: {}, signal };
  const prepare = routes.get('/exec/prepare')!;
  const res = await prepare.handler({ ...request, body: { sessionName: 'session', accountId: 'fixture', code: 'echo fixture' } });
  const { ticket } = res.body as { ticket: string };
  const chunks: string[] = [];
  const rawReply = {
    header: vi.fn(),
    send: (stream: PassThrough) => stream.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8'))),
  };
  const streamRoute = routes.get('/exec/stream')!;
  await expect(streamRoute.handler({ ...request, body: { ticket }, rawReply })).resolves.toEqual({ handled: true });
  expect(chunks.join('')).toContain('"type":"output","chunk":"fixture output"');
  expect(chunks.join('')).toContain('"type":"result","ok":true');
  expect(release).toHaveBeenCalledOnce();
  await expect(streamRoute.handler({ ...request, body: { ticket }, rawReply })).resolves.toMatchObject({ status: 409 });
  expect(driver.exec).toHaveBeenCalledOnce();
});

it('adopts only the same account and endpoint and atomically removes its pending record', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-colab-pending-fixture-'));
  dirs.push(folder);
  const ledger = new ColabLedgerStore(folder);
  const record = recordPendingAllocation(ledger, {
    accountId: 'fixture', hardware: 'G4', sessionName: 'session', endpoint: 'fixture-g4',
    reason: 'g4_probe_pending', detail: 'synthetic record',
  });
  const callHelper = vi.fn(async (_operation: string) => ({
    ok: true,
    data: { accounts: [{ id: 'fixture', ok: true, assignments: [{ endpoint: 'fixture-g4', accelerator: 'G4', variant: 'GPU', shape: 'STD' }] }] },
  }));
  const accounts = { callHelper } as unknown as AccountStore;
  const execWsl = vi.fn(async () => ({ ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:fixture-g4\n', stderr: '' }));
  const deps = { ledger, accounts, distro: 'fixture', execWsl };
  await expect(resolvePendingAllocation(deps, { id: record.id, action: 'confirm_ended' })).resolves.toMatchObject({ ok: false });
  await expect(resolvePendingAllocation(deps, { id: record.id, action: 'adopt' })).resolves.toEqual({ ok: true });
  expect(callHelper.mock.calls.every((call) => call[0] === 'assignments')).toBe(true);
  const reloaded = new ColabLedgerStore(folder);
  expect(reloaded.listPendingAllocations()).toEqual([]);
  expect(reloaded.getManaged('fixture-g4', 'fixture')).toMatchObject({
    hardware: 'G4', reused: true, watchdogArmed: false, autoStopAtMs: null,
  });
});

it('rotates on 429 and auth_reject with autoSwitchAccount, preserves per-tier 412 scope, and blocks G4 or exit 78 rotation', async () => {
  const mkProvisioner = (opts: { failExit?: number; failStderr: string; hardware?: 'L4' | 'G4' }) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-colab-rotate-fixture-'));
    dirs.push(folder);
    const ledger = new ColabLedgerStore(folder);
    const cooldowns = new AccountCooldownTracker({ now: () => Date.now() });
    const a1 = { id: 'acct-a', email: 'a@example.invalid', createdAt: 1, updatedAt: 1 };
    const a2 = { id: 'acct-b', email: 'b@example.invalid', createdAt: 1, updatedAt: 1 };
    let activeId = a1.id;
    const rounds = new Map<string, number>();
    const switches: string[] = [];
    let allocCalls = 0;
    const accounts = {
      slotLock: new SlotLock(),
      getActiveAccountId: () => activeId,
      listSaved: () => [a1, a2],
      syncSlotStatus: async () => ({ ok: true, keyringAvailable: true, hasToken: true, activeAccountId: activeId, slotEmail: null, unadoptedEmail: null, recoveredPendingAdd: false, legacyTokenPresent: false }),
      callHelper: async (op: string, args: string[] = []) => {
        if (op !== 'assignments') return { ok: true, data: {} };
        const id = args[0] ?? '';
        const r = (rounds.get(id) ?? 0) + 1;
        rounds.set(id, r);
        const list = id === a2.id && r >= 2
          ? [{ endpoint: 'ep-b-ok', accelerator: opts.hardware ?? 'L4', variant: 'GPU', shape: 'STD', proxy_host: null }]
          : [];
        return { ok: true, data: { accounts: [{ id, ok: true, assignments: list }] } };
      },
    } as unknown as AccountStore;
    const provisioner = new ColabProvisioner({
      providerId: 'colab',
      pluginRootDir: path.resolve(fileURLToPath(new URL('..', import.meta.url))),
      keepalive: { touch: () => {}, stop: () => {} } as unknown as WslHostKeepalive,
      accounts,
      ledger,
      cooldowns,
      getDistro: () => 'fixture',
      getColabPath: () => 'colab',
      getPythonPath: () => 'python3',
      getAccountUsage: (id) => ({ accountId: id, balanceCu: 50, burnRateCuPerHour: 1.5, assignmentsCount: 0, etaHours: 30, updatedAt: Date.now(), stale: false, history: [] }),
      listActiveTunnels: () => [],
      switchAccount: async (id) => { switches.push(id); activeId = id; return id === a2.id ? a2 : a1; },
      onStopSession: async () => {},
      onChange: () => {},
      runPatchScript: async () => ({ ok: true, degraded: false, summary: 'ok', state: 'active' }),
      orphanReapGraceMs: 0,
      probeRetryDelaysMs: [0],
      execRunner: {
        runDirectPython: async () => ({ ok: true, exitCode: 0, stdout: 'STELAXIS_GPU:NVIDIA L4, 23034\n', stderr: '' }),
        deployWatchdog: async () => true,
      } as unknown as ColabExecRunner,
      runWslScript: async (_d, script) => {
        if (script.includes('STELAXIS_STATE_EP:')) return { ok: true, exitCode: 0, stdout: allocCalls >= 2 ? 'STELAXIS_STATE_EP:ep-b-ok\n' : '', stderr: '' };
        allocCalls += 1;
        if (allocCalls === 1) return { ok: false, exitCode: opts.failExit ?? 1, stdout: '', stderr: opts.failStderr };
        return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
    return { provisioner, cooldowns, switches, getCalls: () => allocCalls, accounts, ledger };
  };

  // 429 marks global cooldown and rotates to acct-b without changing tier
  const r429 = mkProvisioner({ failStderr: 'HTTP 429 Too Many Requests' });
  const s429 = await r429.provisioner.acquire({ hardware: 'L4', autoSwitchAccount: true, autoRetry: false }, () => {});
  expect(s429).toMatchObject({ accountId: 'acct-b', hardware: 'L4', endpoint: 'ep-b-ok' });
  expect(r429.switches).toEqual(['acct-b']);
  expect(r429.cooldowns.getCooldown('acct-a', Date.now(), 'T4')?.kind).toBe('429_rate');

  // auth_reject marks auth_invalid and rotates to acct-b; routing rejects acct-a with auth_invalid
  const rAuth = mkProvisioner({ failStderr: 'HTTP 403 Forbidden' });
  const sAuth = await rAuth.provisioner.acquire({ hardware: 'L4', autoSwitchAccount: true, autoRetry: false }, () => {});
  expect(sAuth).toMatchObject({ accountId: 'acct-b', hardware: 'L4', endpoint: 'ep-b-ok' });
  expect(rAuth.switches).toEqual(['acct-b']);
  expect(rAuth.cooldowns.getCooldown('acct-a')?.kind).toBe('auth_invalid');
  const routedAuth = selectBestAccount(buildRoutingInputForAccounts({
    tier: 'L4', savedAccountIds: ['acct-a'], managed: [], activeTasks: [], cooldowns: rAuth.cooldowns,
    getAccountUsage: (id) => ({ accountId: id, balanceCu: 50, burnRateCuPerHour: 1.5, assignmentsCount: 0, etaHours: 30, updatedAt: Date.now(), stale: false, history: [] }),
    minBalanceCu: 5, maxConcurrentPerAccount: 3,
  }));
  expect(routedAuth.accountId).toBeNull();
  expect(routedAuth.rejected).toEqual([{ id: 'acct-a', code: 'auth_invalid' }]);

  // Per-(accountId, tier) 412 isolation: L4 cooldown skips acct-a for L4 but still allows T4
  const cdTier = new AccountCooldownTracker({ now: () => Date.now() });
  cdTier.markCooldown('acct-a', '412_limit', Date.now(), 'limit', 'L4');
  const mkInput = (tier: 'L4' | 'T4') => buildRoutingInputForAccounts({
    tier, savedAccountIds: ['acct-a'], managed: [], activeTasks: [], cooldowns: cdTier,
    getAccountUsage: (id) => ({ accountId: id, balanceCu: 50, burnRateCuPerHour: 1.5, assignmentsCount: 0, etaHours: 30, updatedAt: Date.now(), stale: false, history: [] }),
    minBalanceCu: 5, maxConcurrentPerAccount: 3,
  });
  expect(selectBestAccount(mkInput('L4')).accountId).toBeNull();
  expect(selectBestAccount(mkInput('T4')).accountId).toBe('acct-a');

  // quota_insufficient marks tier cooldown and rotates to acct-b without changing tier (still blocked on G4)
  const rQuota = mkProvisioner({ failStderr: 'Error: quota_exceeded - out of compute units' });
  const sQuota = await rQuota.provisioner.acquire({ hardware: 'L4', autoSwitchAccount: true, autoRetry: false }, () => {});
  expect(sQuota).toMatchObject({ accountId: 'acct-b', hardware: 'L4', endpoint: 'ep-b-ok' });
  expect(rQuota.switches).toEqual(['acct-b']);
  expect(rQuota.cooldowns.getCooldown('acct-a', Date.now(), 'L4')?.kind).toBe('412_limit');
  expect(rQuota.cooldowns.getCooldown('acct-a', Date.now(), 'T4')).toBeNull();
  const rQuotaG4 = mkProvisioner({ failStderr: 'Error: quota_exceeded - out of compute units', hardware: 'G4' });
  await expect(rQuotaG4.provisioner.acquire({ hardware: 'G4', autoSwitchAccount: true, autoRetry: false }, () => {})).rejects.toThrow(/quota_exceeded/);
  expect(rQuotaG4.switches).toEqual([]);

  // G4 NEVER rotates even with autoSwitchAccount: true
  const rG4 = mkProvisioner({ failStderr: 'TooManyAssignmentsError', hardware: 'G4' });
  await expect(rG4.provisioner.acquire({ hardware: 'G4', autoSwitchAccount: true, autoRetry: false }, () => {})).rejects.toThrow(/TooManyAssignmentsError/);
  expect(rG4.switches).toEqual([]);
  expect(rG4.getCalls()).toBe(1);

  // exit 78 (ambiguous_in_flight) NEVER rotates or marks cooldown, always records pending
  const r78 = mkProvisioner({ failExit: 78, failStderr: 'STELAXIS_ASSIGNMENT_STARTED\nHTTP 412 Precondition Failed' });
  await expect(r78.provisioner.acquire({ hardware: 'L4', autoSwitchAccount: true, autoRetry: false }, () => {})).rejects.toThrow(/待核对/);
  expect(r78.switches).toEqual([]);
  expect(r78.cooldowns.getCooldown('acct-a', Date.now(), 'L4')).toBeNull();
  expect(r78.provisioner.listPendingAllocations()).toHaveLength(1);
});

it('fast-fails local_pre_http errors without pending lock or 10s grace wait, and escalates 429 cooldowns', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-colab-prehttp-fixture-'));
  dirs.push(folder);
  const ledger = new ColabLedgerStore(folder);
  const a1 = { id: 'acct-a', email: 'a@example.invalid', createdAt: 1, updatedAt: 1 };
  const accounts = {
    slotLock: new SlotLock(), getActiveAccountId: () => a1.id, listSaved: () => [a1],
    syncSlotStatus: async () => ({ ok: true, keyringAvailable: true, hasToken: true, activeAccountId: a1.id, slotEmail: null, unadoptedEmail: null, recoveredPendingAdd: false, legacyTokenPresent: false }),
    callHelper: async () => ({ ok: true, data: { accounts: [{ id: a1.id, ok: true, assignments: [] }] } }),
  } as unknown as AccountStore;
  const provisioner = new ColabProvisioner({
    providerId: 'colab', pluginRootDir: path.resolve(fileURLToPath(new URL('..', import.meta.url))),
    keepalive: { touch: () => {}, stop: () => {} } as unknown as WslHostKeepalive,
    accounts, ledger, getDistro: () => 'fixture', getColabPath: () => 'colab', getPythonPath: () => 'python3',
    getAccountUsage: (id) => ({ accountId: id, balanceCu: 50, burnRateCuPerHour: 1.5, assignmentsCount: 0, etaHours: 30, updatedAt: Date.now(), stale: false, history: [] }),
    onStopSession: async () => {}, onChange: () => {},
    runPatchScript: async () => ({ ok: true, degraded: false, summary: 'ok', state: 'active' }),
    orphanReapGraceMs: 10_000,
    execRunner: { runDirectPython: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }), deployWatchdog: async () => true } as unknown as ColabExecRunner,
    runWslScript: async () => ({ ok: false, exitCode: 1, stdout: '', stderr: 'ProxyError: Cannot connect to proxy' }),
  });
  const t0 = Date.now();
  await expect(provisioner.acquire({ hardware: 'L4', autoRetry: false }, () => {})).rejects.toThrow(/代理连接失败/);
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(provisioner.listPendingAllocations()).toEqual([]);

  const cd = new AccountCooldownTracker({ limit412Ms: 100, now: () => 1000 });
  const first = cd.markCooldown('acct-a', '429_rate', 1000, 'rate');
  const second = cd.markCooldown('acct-a', '429_rate', 1100, 'rate');
  expect(first.untilMs).toBe(1100);
  expect(second.untilMs).toBe(1300);
  cd.clearCooldown('acct-a', 'L4');
  expect(cd.getCooldown('acct-a', 1150, 'T4')).toBeNull();
});

it('scores accounts by estimatedCu + minBalanceCu and prefers fewer active sessions over higher balance', () => {
  const res = selectBestAccount({
    accounts: [
      { id: 'acct-big-busy', balanceCu: 120, activeSessions: 1 },
      { id: 'acct-idle-mid', balanceCu: 40, activeSessions: 0 },
      { id: 'acct-under-est', balanceCu: 14, activeSessions: 0 },
    ],
    minBalanceCu: 5,
    estimatedCu: 10,
    maxConcurrentPerAccount: 3,
    stickyPreferred: false,
  });
  expect(res.accountId).toBe('acct-idle-mid');
  expect(res.rejected).toEqual([{ id: 'acct-under-est', code: 'balance_insufficient' }]);
});

it('retries nvidia-smi probe before failing VRAM and handles deployWatchdog false/throw uniformly without stopping GPU', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-colab-postalloc-fixture-'));
  dirs.push(folder);
  const ledger = new ColabLedgerStore(folder);
  const onStopSession = vi.fn(async () => {});
  let probeCalls = 0;
  const makeCtx = (deployWatchdog: () => Promise<boolean>, name: string, ep: string): PostAllocContext => ({
    providerId: 'colab', pluginRootDir: path.resolve(fileURLToPath(new URL('..', import.meta.url))),
    ledger, onStopSession, emit: () => {}, signal: new AbortController().signal,
    req: { hardware: 'L4', maxRuntimeSec: 1800 }, defaults: ledger.getDefaults(),
    accountId: 'acct-a', accountEmail: 'a@example.invalid', sessionName: name,
    assignment: { endpoint: ep, accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null },
    ownershipVerified: true, attempt: 1, maxAttempts: 2, minVramMib: 20_000, onExhausted: 'stop_and_fail',
    probeRetryDelaysMs: [0, 0, 0],
    execRunner: {
      runDirectPython: async () => {
        probeCalls += 1;
        if (probeCalls < 3) return { ok: false, exitCode: 1, stdout: '', stderr: 'warming up', error: 'timeout' };
        return { ok: true, exitCode: 0, stdout: 'STELAXIS_GPU:NVIDIA L4, 23034\n', stderr: '' };
      },
      deployWatchdog,
    } as unknown as ColabExecRunner,
  });

  const rFalse = await finalizeAllocatedSession(makeCtx(async () => false, 's-false', 'ep-false'));
  expect(rFalse.status).toBe('ready');
  expect(probeCalls).toBe(3);
  if (rFalse.status === 'ready') expect(rFalse.session.watchdogArmed).toBe(false);
  expect(ledger.getManaged('ep-false')?.guardWarnings.join('')).toContain('看门狗');
  expect(ledger.getManaged('ep-false')?.reused).toBe(false);

  probeCalls = 2;
  const rThrow = await finalizeAllocatedSession(makeCtx(async () => { throw new Error('ssh blip'); }, 's-throw', 'ep-throw'));
  expect(rThrow.status).toBe('ready');
  if (rThrow.status === 'ready') expect(rThrow.session.watchdogArmed).toBe(false);
  expect(ledger.getManaged('ep-throw')?.guardWarnings.join('')).toContain('看门狗');
  expect(onStopSession).not.toHaveBeenCalled();
});

it('rotates accounts on 503 before downgrading fallbackTiers, honors maxAttempts, and skips conflicting accounts in preflight', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-colab-503-fb-fixture-'));
  dirs.push(folder);
  const ledger = new ColabLedgerStore(folder);
  const cooldowns = new AccountCooldownTracker({ now: () => Date.now() });
  const a1 = { id: 'acct-a', email: 'a@example.invalid', createdAt: 1, updatedAt: 1 };
  const a2 = { id: 'acct-b', email: 'b@example.invalid', createdAt: 1, updatedAt: 1 };
  const a3 = { id: 'acct-c', email: 'c@example.invalid', createdAt: 1, updatedAt: 1 };
  let activeId = a1.id;
  const switches: string[] = [];
  const triedTiers: string[] = [];
  const rounds = new Map<string, number>();
  const accounts = {
    slotLock: new SlotLock(), getActiveAccountId: () => activeId, listSaved: () => [a1, a2, a3],
    syncSlotStatus: async () => ({ ok: true, keyringAvailable: true, hasToken: true, activeAccountId: activeId, slotEmail: null, unadoptedEmail: null, recoveredPendingAdd: false, legacyTokenPresent: false }),
    callHelper: async (op: string, args: string[] = []) => {
      if (op !== 'assignments') return { ok: true, data: {} };
      const id = args[0] ?? '';
      const r = (rounds.get(id) ?? 0) + 1;
      rounds.set(id, r);
      const list = id === a2.id && r >= 2
        ? [{ endpoint: 'ep-h100-b', accelerator: 'H100', variant: 'GPU', shape: 'STD', proxy_host: null }] : [];
      return { ok: true, data: { accounts: [{ id, ok: true, assignments: list }] } };
    },
  } as unknown as AccountStore;
  const usages: Record<string, number> = { [a1.id]: 50, [a2.id]: 60, [a3.id]: 40 };
  const provisioner = new ColabProvisioner({
    providerId: 'colab', pluginRootDir: path.resolve(fileURLToPath(new URL('..', import.meta.url))),
    keepalive: { touch: () => {}, stop: () => {} } as unknown as WslHostKeepalive,
    accounts, ledger, cooldowns, getDistro: () => 'fixture', getColabPath: () => 'colab', getPythonPath: () => 'python3',
    getAccountUsage: (id) => ({ accountId: id, balanceCu: usages[id] ?? 0, burnRateCuPerHour: 1.5, assignmentsCount: 0, etaHours: 30, updatedAt: Date.now(), stale: false, history: [] }),
    listActiveTunnels: () => [],
    switchAccount: async (id) => { switches.push(id); activeId = id; return [a1, a2, a3].find((x) => x.id === id)!; },
    onStopSession: async () => {}, onChange: () => {},
    runPatchScript: async () => ({ ok: true, degraded: false, summary: 'ok', state: 'active' }),
    orphanReapGraceMs: 0, probeRetryDelaysMs: [0],
    execRunner: {
      runDirectPython: async () => ({ ok: true, exitCode: 0, stdout: 'STELAXIS_GPU:NVIDIA H100, 81559\n', stderr: '' }),
      deployWatchdog: async () => true,
    } as unknown as ColabExecRunner,
    runWslScript: async (_d, script) => {
      if (script.includes('STELAXIS_STATE_EP:')) return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:ep-h100-b\n', stderr: '' };
      const tier = script.replaceAll("'\\''", "'").match(/'--gpu' '([^']+)'/)?.[1] ?? '';
      triedTiers.push(`${activeId}:${tier}`);
      if (triedTiers.length === 1) return { ok: false, exitCode: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' };
      return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' };
    },
  });

  // 1) Preflight skips acct-b when acct-b has a pending conflict for sessionName 'dup-name', routing to acct-c cleanly
  usages[a1.id] = 1;
  recordPendingAllocation(ledger, { accountId: a2.id, sessionName: 'dup-name', hardware: 'L4', reason: 'unknown_outcome', detail: 'pending' });
  expect(await provisioner.validateStartPreconditions({ hardware: 'L4', sessionName: 'dup-name', autoSwitchAccount: true })).toEqual({ ok: true });
  ledger.clearPendingAllocation({ accountId: a2.id, sessionName: 'dup-name' });
  usages[a1.id] = 50;

  // 2) On H100 503 with fallbackTiers=['A100'], rotates to healthy acct-b on H100 BEFORE downgrading to A100
  const sess = await provisioner.acquire({ hardware: 'H100', fallbackTiers: ['A100'], autoSwitchAccount: true, maxAttempts: 3 }, () => {});
  expect(sess).toMatchObject({ accountId: 'acct-b', hardware: 'H100', endpoint: 'ep-h100-b' });
  expect(triedTiers).toEqual(['acct-a:H100', 'acct-b:H100']);
  expect(switches).toEqual(['acct-b']);
});
