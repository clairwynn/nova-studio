import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ComputeOverview,
  ComputeProvider,
  ComputeSession,
  PluginContext,
  PluginHttpRequest,
  PluginRouteDefinition,
} from '@stelaxis/plugin-sdk';
import {
  AccountCooldownTracker,
  DEFAULT_COOLDOWN_412_MS,
  DEFAULT_COOLDOWN_503_MS,
  getTierRecommendedMinBalanceCu,
  parseAccountRoutingInput,
  selectBestAccount,
  type AccountRoutingInput,
  type AccountRoutingResult,
} from '../src/accountRouter.js';
import { AccountStore, SlotLock, type KeyringSlotStatus, type SavedAccountMeta } from '../src/accountStore.js';
import { computeNextAutoStopDeadline, evaluateSessionCostGuard } from '../src/costGuard.js';
import type { ColabExecRunner } from '../src/execRunner.js';
import { WslColabDriver, type ColabDriver } from '../src/driver.js';
import { buildPoolSummary, resolveTierMinBalanceCu, selectAccountForTierFromPool } from '../src/driverPool.js';
import { ColabLedgerStore, DEFAULT_COLAB_SETTINGS, hardwareRateKey, type ManagedSessionRecord } from '../src/ledger.js';
import {
  buildColabNewArgs,
  diffNewEndpoints,
  isCapacityQueueError,
  isHttp412LimitError,
  isNonRetryableAllocationError,
  sleepAbortable,
  validateSessionName,
  type ColabAcquireRequest,
} from '../src/provisionerGuards.js';
import {
  ColabProvisioner,
  isDefiniteAllocationRejection,
  type ProvisionerDeps,
} from '../src/provisioner.js';
import { reconcilePendingFromLiveSessions } from '../src/pendingReconcile.js';
import colabServerPlugin, {
  createColabComputeProvider,
  G4_AUTO_RELEASE_PROTECTED_CODE,
  G4ReleaseProtectedError,
  registerColabRoutes,
} from '../src/server.js';
import { buildSshTunnelScript, validateTunnelPorts } from '../src/tunnelManager.js';
import {
  advanceManagedSpend,
  attributeSessionRates,
  extractRegionFromProxyHost,
  PUBLISHED_RATES_CU_PER_HOUR,
  UsageTracker,
  type AccountUsageSnapshot,
  type RemoteAssignment,
} from '../src/usageTracker.js';
import { assertAccountId, assertOptionalHealthPath, isValidAccountId, isValidSessionName } from '../src/validators.js';
import { buildAccountStatePathExpr, filterUsableWslDistros, isCliVersionSupported, WslHostKeepalive } from '../src/wslHost.js';
import {
  BRIDGE_MAGIC,
  BridgeFrameDecoder,
  encodeBridgeFrame,
  FRAME_DATA,
  FRAME_READY,
  parseProxyEndpoint,
  parseWindowsProxyServer,
  WslProxyBridge,
  type ParsedProxyEndpoint,
  type ProxyResolution,
  type WslProxyBridgeDeps,
} from '../src/wslProxyBridge.js';
import { buildColabDownloadCommand, buildColabUploadCommand } from '../src/wslTransfer.js';
import {
  buildColabCmdSnippet,
  buildRemoteSha256VerifyCmd,
  formatDriveMountError,
  shellQuote,
  winPathToWsl,
} from '../src/wslTransport.js';

const NOW_MS = 1_700_000_000_000;
const tmpDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const ACCT_ALPHA: SavedAccountMeta = { id: 'acct-alpha', email: 'alpha@example.invalid', createdAt: NOW_MS, updatedAt: NOW_MS };
const ACCT_BETA: SavedAccountMeta = { id: 'acct-beta', email: 'beta@example.invalid', createdAt: NOW_MS, updatedAt: NOW_MS };
const ACCT_GAMMA: SavedAccountMeta = { id: 'acct-gamma', email: 'gamma@example.invalid', createdAt: NOW_MS, updatedAt: NOW_MS };

function makeManaged(overrides: Partial<ManagedSessionRecord> = {}): ManagedSessionRecord {
  const t = overrides.startedAtMs ?? NOW_MS;
  return {
    name: 'stelaxis-l4-reuse',
    accountId: ACCT_ALPHA.id,
    endpoint: 'm-s-fake-alpha-01',
    hardware: 'L4',
    gpuName: 'NVIDIA L4',
    vramMib: 23034,
    region: 'us-central1',
    highMem: false,
    startedAtMs: t,
    policy: { maxRuntimeSec: 7200, idleTimeoutSec: null, maxSpendCu: 20, minBalanceCu: 5, winddownGraceSec: 300 },
    autoStopAtMs: t + 7200_000,
    watchdogArmed: true,
    driveMounted: false,
    estimatedSpendCu: 0.5,
    lastSpendTickMs: t,
    guardWarnings: [],
    ...overrides,
  };
}

function makeUsage(accountId: string, balanceCu: number | null, overrides: Partial<AccountUsageSnapshot> = {}): AccountUsageSnapshot {
  return {
    accountId,
    balanceCu,
    burnRateCuPerHour: 1.5,
    assignmentsCount: 0,
    etaHours: balanceCu !== null ? Number((balanceCu / 1.5).toFixed(1)) : null,
    updatedAt: NOW_MS,
    stale: false,
    history: [],
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function createFakeAccounts(opts: {
  saved?: SavedAccountMeta[];
  activeAccountId?: string | null;
  syncSlotStatusImpl?: () => Promise<KeyringSlotStatus>;
  callHelperImpl?: (op: string, args?: string[]) => Promise<{ ok: boolean; data?: unknown; error?: string }>;
}) {
  const state = {
    saved: (opts.saved ?? [ACCT_ALPHA]).map((a) => ({ ...a })),
    activeAccountId: opts.activeAccountId !== undefined ? opts.activeAccountId : ACCT_ALPHA.id,
  };
  const log = { syncCalls: 0, helperCalls: [] as { op: string; args: string[] }[] };
  const fake = {
    slotLock: new SlotLock(),
    getActiveAccountId: () => state.activeAccountId,
    listSaved: () => state.saved.map((a) => ({ ...a })),
    async syncSlotStatus(): Promise<KeyringSlotStatus> {
      log.syncCalls += 1;
      if (opts.syncSlotStatusImpl) return opts.syncSlotStatusImpl();
      return {
        ok: true,
        keyringAvailable: true,
        hasToken: Boolean(state.activeAccountId),
        activeAccountId: state.activeAccountId,
        slotEmail: null,
        unadoptedEmail: null,
        recoveredPendingAdd: false,
        legacyTokenPresent: false,
      };
    },
    async callHelper(op: string, args: string[] = []) {
      log.helperCalls.push({ op, args: [...args] });
      if (opts.callHelperImpl) return opts.callHelperImpl(op, args);
      return { ok: true, data: { accounts: [] } };
    },
  };
  return { store: fake as unknown as AccountStore, state, log };
}

function createFakeExec(overrides?: {
  runDirectPython?: () => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string }>;
  deployWatchdog?: () => Promise<boolean>;
}) {
  const log = { probeCalls: 0, watchdogCalls: 0 };
  const fake = {
    async runDirectPython() {
      log.probeCalls += 1;
      if (overrides?.runDirectPython) return overrides.runDirectPython();
      return { ok: true, exitCode: 0, stdout: 'STELAXIS_GPU:NVIDIA L4, 23034', stderr: '' };
    },
    async deployWatchdog() {
      log.watchdogCalls += 1;
      if (overrides?.deployWatchdog) return overrides.deployWatchdog();
      return true;
    },
    async updateWatchdogConfig(_name: string, _owner: string, patch: { cancelled?: boolean }) {
      return patch.cancelled === true;
    },
  };
  return { execRunner: fake as unknown as ColabExecRunner, log };
}

function createProvisionerHarness(opts: {
  prefix: string;
  saved?: SavedAccountMeta[];
  activeAccountId?: string | null;
  usages?: Record<string, AccountUsageSnapshot | null>;
  assignmentsByRound?: (accountId: string, round: number) => RemoteAssignment[];
  syncSlotStatusImpl?: () => Promise<KeyringSlotStatus>;
  execOverrides?: Parameters<typeof createFakeExec>[0];
  extraDeps?: Partial<ProvisionerDeps>;
}) {
  const dir = makeTempDir(opts.prefix);
  const ledger = new ColabLedgerStore(dir);
  const assignRounds = new Map<string, number>();
  const accountsWrap = createFakeAccounts({
    saved: opts.saved,
    activeAccountId: opts.activeAccountId,
    syncSlotStatusImpl: opts.syncSlotStatusImpl,
    callHelperImpl: async (op, args = []) => {
      if (op === 'assignments') {
        const id = args[0] ?? '';
        const round = (assignRounds.get(id) ?? 0) + 1;
        assignRounds.set(id, round);
        const list = opts.assignmentsByRound ? opts.assignmentsByRound(id, round) : [];
        return {
          ok: true,
          data: {
            accounts: [{
              id,
              ok: true,
              assignments: list.map((a) => ({
                endpoint: a.endpoint,
                accelerator: a.accelerator,
                variant: a.variant,
                shape: a.shape,
                proxy_host: a.proxyHost,
              })),
            }],
          },
        };
      }
      return { ok: true, data: {} };
    },
  });
  const execWrap = createFakeExec(opts.execOverrides);
  const wslLog: string[] = [];
  let patchCalls = 0;
  const stopped: Pick<ManagedSessionRecord, 'name' | 'endpoint' | 'accountId'>[] = [];
  const defaultUsages: Record<string, AccountUsageSnapshot | null> = opts.usages ?? {
    [ACCT_ALPHA.id]: makeUsage(ACCT_ALPHA.id, 50),
    [ACCT_BETA.id]: makeUsage(ACCT_BETA.id, 80),
    [ACCT_GAMMA.id]: makeUsage(ACCT_GAMMA.id, 20),
  };

  const provisioner = new ColabProvisioner({
    providerId: 'stelaxis.provider-colab',
    pluginRootDir: 'C:\\fake-plugin',
    getDistro: () => 'Ubuntu-Test',
    getColabPath: () => '/usr/local/bin/colab',
    getPythonPath: () => '/usr/bin/python3',
    keepalive: new WslHostKeepalive(),
    accounts: accountsWrap.store,
    ledger,
    execRunner: execWrap.execRunner,
    getAccountUsage: (id) => (id in defaultUsages ? defaultUsages[id]! : null),
    orphanReapGraceMs: 0,
    onStopSession: async (target) => {
      stopped.push({ name: target.name, endpoint: target.endpoint ?? '', accountId: target.accountId ?? '' });
    },
    onChange: () => {},
    runPatchScript: async () => {
      patchCalls += 1;
      return { ok: true, degraded: false, summary: 'patched' };
    },
    runWslScript: async (_distro, script) => {
      wslLog.push(script);
      return { ok: true, exitCode: 0, stdout: 'created', stderr: '' };
    },
    ...opts.extraDeps,
  });

  return {
    dir,
    ledger,
    accounts: accountsWrap,
    exec: execWrap,
    provisioner,
    wslLog,
    getPatchCalls: () => patchCalls,
    stopped,
    usages: defaultUsages,
  };
}

function createFakeProxyDeps(overrides: Partial<WslProxyBridgeDeps>) {
  const log = {
    probes: [] as { distro: string; proxyUrl: string | undefined }[],
    tcp: [] as { host: string; port: number }[],
    bridges: [] as { distro: string; pluginRootDir: string; upstream: ParsedProxyEndpoint }[],
    detectCount: 0,
  };
  const deps: WslProxyBridgeDeps = {
    probeGoogleFromWsl: async (d, p) => {
      log.probes.push({ distro: d, proxyUrl: p });
      return overrides.probeGoogleFromWsl ? overrides.probeGoogleFromWsl(d, p) : false;
    },
    isWindowsTcpReachable: async (h, port, t) => {
      log.tcp.push({ host: h, port });
      return overrides.isWindowsTcpReachable ? overrides.isWindowsTcpReachable(h, port, t) : false;
    },
    detectWindowsSystemProxy: async () => {
      log.detectCount += 1;
      return overrides.detectWindowsSystemProxy ? overrides.detectWindowsSystemProxy() : null;
    },
    ensureBridge: async (d, r, u) => {
      log.bridges.push({ distro: d, pluginRootDir: r, upstream: u });
      return overrides.ensureBridge ? overrides.ensureBridge(d, r, u) : null;
    },
    isBridgeAlive: overrides.isBridgeAlive,
    reconnectBackoffMs: overrides.reconnectBackoffMs,
    maxHealWindowMs: overrides.maxHealWindowMs,
    upstreamFailureThreshold: overrides.upstreamFailureThreshold,
    now: overrides.now,
    sleep: overrides.sleep,
    onStateChanged: overrides.onStateChanged,
  };
  return { deps, log };
}

function assertSwitchedEquation(res: AccountRoutingResult, input: AccountRoutingInput): void {
  const expected = Boolean(input.preferredAccountId && res.accountId !== null && res.accountId !== input.preferredAccountId);
  expect(res.switched).toBe(expected);
}

describe('provider-colab native standalone engine invariants', () => {
  it('enforces CLI version >= 0.8.1 and uses independent stelaxis namespace', () => {
    expect(isCliVersionSupported('google-colab-cli 0.8.1')).toBe(true);
    expect(isCliVersionSupported('0.9.0')).toBe(true);
    expect(isCliVersionSupported('0.8.0')).toBe(false);
    expect(isCliVersionSupported(null)).toBe(false);

    const snippet = buildColabCmdSnippet('stelaxis-l4-1', 'a1234567890', '/usr/local/bin/colab', 'http://127.0.0.1:7890');
    expect(snippet).toContain('stelaxis-candidate31/accounts/a1234567890/sessions.json');
    expect(snippet).toContain('HTTP_PROXY="$STELAXIS_PROXY"');
    expect(snippet).toContain('all_proxy="$STELAXIS_PROXY"');
    expect(snippet).not.toContain('colab-playground');
  });

  it('passes -s <sessionName> on colab upload & download commands', () => {
    const up = buildColabUploadCommand('stelaxis-l4-1', '/mnt/d/data.tar', '/content/data.tar');
    const dl = buildColabDownloadCommand('stelaxis-l4-1', '/content/out.tar', '/mnt/d/out.tar');
    expect(up).toContain("upload -s 'stelaxis-l4-1' '/mnt/d/data.tar' '/content/data.tar'");
    expect(dl).toContain("download -s 'stelaxis-l4-1' '/content/out.tar' '/mnt/d/out.tar'");
  });

  it('blocks shell injection / path traversal in accountId and SSRF in healthPath', () => {
    expect(assertAccountId('a1234567890')).toBe('a1234567890');
    for (const bad of ['', '../etc', 'ACCT-UPPER', 'a1$(whoami)', 'a1;id', 'a'.repeat(33)]) {
      expect(isValidAccountId(bad)).toBe(false);
      expect(() => assertAccountId(bad)).toThrow();
    }
    expect(() => buildAccountStatePathExpr('a1`id`')).toThrow();
    expect(() => buildColabCmdSnippet('s1', '../bad')).toThrow();
    expect(isValidSessionName('../bad')).toBe(false);
    expect(isValidSessionName('stelaxis-l4_01.dev')).toBe(true);

    expect(assertOptionalHealthPath('/system_stats')).toBe('/system_stats');
    expect(assertOptionalHealthPath('')).toBeUndefined();
    expect(() => assertOptionalHealthPath('@169.254.169.254/latest')).toThrow();
    expect(() => assertOptionalHealthPath('//evil.com/x')).toThrow();
    expect(() => assertOptionalHealthPath('/bad path')).toThrow();
  });

  it('persists ledger, measured rates, and all 15 guard defaults atomically', () => {
    const dir = makeTempDir('stelaxis-ledger-');
    const store = new ColabLedgerStore(dir);
    expect(store.getDefaults()).toEqual(DEFAULT_COLAB_SETTINGS);
    const updated = store.updateDefaults({ maxRuntimeSec: 3600, maxSpendCu: 12.5, accelerator: 'A100' });
    expect(updated.maxRuntimeSec).toBe(3600);
    expect(updated.maxSpendCu).toBe(12.5);
    expect(updated.accelerator).toBe('A100');

    store.setMeasuredRate('L4', 1.62);
    const reopened = new ColabLedgerStore(dir);
    expect(reopened.getDefaults().maxSpendCu).toBe(12.5);
    expect(reopened.getMeasuredRate('L4')).toBeCloseTo(1.62);
    expect(reopened.resetDefaults().maxRuntimeSec).toBe(7200);
  });

  it('attributes CU burn rates and never freezes estimatedSpendCu across >= 1h gaps (capped at 24h)', () => {
    expect(extractRegionFromProxyHost('8080-m-s-xyz-b.us-west1.prod.r.colab.dev')).toBe('us-west1');
    expect(PUBLISHED_RATES_CU_PER_HOUR['L4']).toBeCloseTo(1.54);
    expect(PUBLISHED_RATES_CU_PER_HOUR['G4']).toBeCloseTo(11.2);
    expect(hardwareRateKey('A100', false, 81920)).toBe('A100:80G');

    const map = attributeSessionRates({
      accountRateCuPerHour: 10.0,
      sessions: [
        { id: 's1', hardware: 'L4', highMem: false, unmanaged: false },
        { id: 's2', hardware: 'L4', highMem: false, unmanaged: true },
      ],
      getMeasured: () => null,
    });
    expect(map.get('s1')).toBeCloseTo(5.0);
    expect(map.get('s2')).toBeCloseTo(5.0);

    const t1 = NOW_MS + 2.5 * 3_600_000;
    const step1 = advanceManagedSpend({ estimatedSpendCu: 1.0, lastSpendTickMs: NOW_MS, rateCuPerHour: 2.0, nowMs: t1 });
    expect(step1.changed).toBe(true);
    expect(step1.estimatedSpendCu).toBeCloseTo(6.0);
    expect(step1.lastSpendTickMs).toBe(t1);

    const stepCap = advanceManagedSpend({ estimatedSpendCu: 1.0, lastSpendTickMs: NOW_MS, rateCuPerHour: 2.0, nowMs: NOW_MS + 30 * 3_600_000 });
    expect(stepCap.estimatedSpendCu).toBeCloseTo(49.0);
  });

  it('evaluates Layer-2 Cost Guard warnings (80%), hard stops (100%), floor <=, and unknown/no usage warnings', () => {
    const base = makeManaged({ estimatedSpendCu: 8.5, startedAtMs: NOW_MS - 3_600_000, autoStopAtMs: NOW_MS + 3_600_000 });
    base.policy.maxSpendCu = 10;
    const warnRes = evaluateSessionCostGuard({ session: base, usage: makeUsage('acct-alpha', 20), nowMs: NOW_MS });
    expect(warnRes.shouldStop).toBe(false);
    expect(warnRes.warnings.some((w) => w.includes('8.50 / 10'))).toBe(true);

    expect(evaluateSessionCostGuard({ session: { ...base, estimatedSpendCu: 10.1 }, usage: makeUsage('acct-alpha', 20), nowMs: NOW_MS }).shouldStop).toBe(true);
    expect(evaluateSessionCostGuard({ session: { ...base, estimatedSpendCu: 2 }, usage: makeUsage('acct-alpha', 5.0), nowMs: NOW_MS }).shouldStop).toBe(true);
    expect(evaluateSessionCostGuard({ session: { ...base, estimatedSpendCu: 2 }, usage: makeUsage('acct-alpha', 4.9), nowMs: NOW_MS }).shouldStop).toBe(true);

    const nearFloor = evaluateSessionCostGuard({ session: { ...base, estimatedSpendCu: 2 }, usage: makeUsage('acct-alpha', 7.0), nowMs: NOW_MS });
    expect(nearFloor.shouldStop).toBe(false);
    expect(nearFloor.warnings.some((w) => w.includes('接近保底下限'))).toBe(true);

    const nullBal = evaluateSessionCostGuard({ session: base, usage: makeUsage('acct-alpha', null), nowMs: NOW_MS });
    expect(nullBal.shouldStop).toBe(false);
    expect(nullBal.warnings.some((w) => w.includes('余额数据过期'))).toBe(true);
    expect(evaluateSessionCostGuard({ session: base, usage: null, nowMs: NOW_MS }).shouldStop).toBe(false);
  });

  it('prevents sliding workload keepalive from compounding +2h infinitely across 16x15m ticks', () => {
    let deadline = NOW_MS + 7200_000;
    for (let tick = 1; tick <= 16; tick++) {
      deadline = computeNextAutoStopDeadline({ nowMs: NOW_MS + tick * 15 * 60_000, currentAutoStopAtMs: deadline, durationSec: 7200, mode: 'sliding' });
    }
    const endNow = NOW_MS + 4 * 3_600_000;
    expect(deadline - endNow).toBe(7200_000);
    expect(computeNextAutoStopDeadline({ nowMs: endNow, currentAutoStopAtMs: deadline, durationSec: 7200, mode: 'additive' }) - endNow).toBe(14_400_000);
  });

  it('validates provisioning args (uppercase TPU, G4, --high-mem), 503 vs 412 detection, and orphan diffs', () => {
    expect(validateSessionName('stelaxis-l4_01.dev')).toBe(true);
    expect(validateSessionName('../bad')).toBe(false);
    expect(buildColabNewArgs({ sessionName: 's1', hardware: 'L4', highMem: true })).toEqual(['new', '-s', 's1', '--gpu', 'L4']);
    expect(buildColabNewArgs({ sessionName: 's2', hardware: 'A100', highMem: true })).toEqual(['new', '-s', 's2', '--gpu', 'A100', '--high-mem']);
    expect(buildColabNewArgs({ sessionName: 's3', hardware: 'V6E1' })).toEqual(['new', '-s', 's3', '--tpu', 'V6E1']);
    expect(buildColabNewArgs({ sessionName: 's4', hardware: 'V5E1' })).toEqual(['new', '-s', 's4', '--tpu', 'V5E1']);
    expect(buildColabNewArgs({ sessionName: 's5', hardware: 'G4', highMem: true })).toEqual(['new', '-s', 's5', '--gpu', 'G4']);

    const err412 = 'TooManyAssignmentsError: too many active sessions, or a temporary usage or capacity limit';
    expect(isCapacityQueueError(err412)).toBe(false);
    expect(isHttp412LimitError(err412)).toBe(true);
    expect(isNonRetryableAllocationError(err412)).toBe(true);
    expect(isCapacityQueueError('HTTP 412 Precondition Failed: capacity')).toBe(false);
    expect(isCapacityQueueError('HTTP 503 Service Unavailable: cannot connect to GPU')).toBe(true);

    const diff = diffNewEndpoints(
      [{ endpoint: 'ep-1', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null }],
      [
        { endpoint: 'ep-1', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null },
        { endpoint: 'ep-orphan', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null },
      ],
    );
    expect(diff.map((d) => d.endpoint)).toEqual(['ep-orphan']);
  });

  it('blocks reserved Colab port 8080 and embeds FD-3 orphan guard + POSIX-quoted ProxyCommand in OpenSSH tunnels', () => {
    expect(validateTunnelPorts(8188, 8080).ok).toBe(false);
    expect(validateTunnelPorts(8188, 8188).ok).toBe(true);
    const script = buildSshTunnelScript({
      sessionName: 'stelaxis-l4-1', accountId: 'a1', localPort: 8188, remotePort: 8188,
      proxyGuardWslPath: '/mnt/d/云端/scripts/stelaxis_proxy_guard.py', proxyUrl: 'http://127.0.0.1:7890', forceSshSlot: true,
    });
    expect(script).toContain('-F /dev/null');
    expect(script).toContain('stelaxis_proxy_guard.py');
    expect(script).toContain('exec 3<&0');
    expect(script).toContain('cat <&3');
    expect(script).toContain('</dev/null &');
    expect(script).toContain('wait "$SSH_PID" || RC=$?');
    expect(script).not.toContain('@Q}');
    expect(script).toContain('sq()');
    expect(script).toContain('PYTHONSAFEPATH=1');
    expect(script).not.toContain(' -P ');
    expect(script).toContain('%%');
    expect(script).toContain('--force');
    expect(script).toContain('HTTP_PROXY="$STELAXIS_PROXY"');
    expect(script).not.toContain('colab-playground');
  });

  it('normalizes Windows verbatim and WSL UNC paths cleanly in winPathToWsl', () => {
    expect(winPathToWsl('\\\\?\\D:\\云端\\data\\out.tar')).toBe('/mnt/d/云端/data/out.tar');
    expect(winPathToWsl('C:\\Users\\demo\\a.txt')).toBe('/mnt/c/Users/demo/a.txt');
    expect(winPathToWsl('\\\\wsl.localhost\\Ubuntu-24.04\\home\\demo\\test.py')).toBe('/home/demo/test.py');
    expect(winPathToWsl('\\\\wsl$\\Ubuntu\\tmp\\demo')).toBe('/tmp/demo');
    expect(winPathToWsl('/mnt/d/already/posix')).toBe('/mnt/d/already/posix');
  });

  it('filters Docker Desktop utility distros and classifies non-retryable allocation errors', () => {
    expect(filterUsableWslDistros(['Ubuntu-24.04', 'docker-desktop', 'docker-desktop-data', 'Ubuntu'])).toEqual(['Ubuntu-24.04', 'Ubuntu']);
    expect(isNonRetryableAllocationError('TooManyAssignmentsError: too many active sessions')).toBe(true);
    expect(isNonRetryableAllocationError('HTTP 401 Unauthorized: RefreshError')).toBe(true);
    expect(isNonRetryableAllocationError('HTTP 403 RefreshError')).toBe(true);
    expect(isNonRetryableAllocationError('HTTP 503 Service Unavailable')).toBe(false);
  });

  it('parses Windows proxy strings and decodes split/prefixed WslProxyBridge frames (oversized fail-closed)', () => {
    expect(parseWindowsProxyServer('127.0.0.1:7890')).toBe('http://127.0.0.1:7890');
    expect(parseWindowsProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891')).toBe('http://127.0.0.1:7891');
    expect(parseWindowsProxyServer('socks=127.0.0.1:1080')).toBe('socks5h://127.0.0.1:1080');
    expect(parseProxyEndpoint('127.0.0.1:7890')).toMatchObject({ scheme: 'http', host: '127.0.0.1', port: 7890, isLocalhost: true });
    expect(parseProxyEndpoint('http://192.168.1.10:8080')?.isLocalhost).toBe(false);

    const decoder = new BridgeFrameDecoder();
    const wire = Buffer.concat([
      Buffer.from('noise-before-magic'),
      BRIDGE_MAGIC,
      encodeBridgeFrame(FRAME_READY, 41235),
      encodeBridgeFrame(FRAME_DATA, 7, Buffer.from('hello-colab')),
    ]);
    const decoded = [];
    for (let i = 0; i < wire.length; i += 3) decoded.push(...decoder.push(wire.subarray(i, i + 3)));
    expect(decoded).toHaveLength(2);
    expect(decoded[0]).toMatchObject({ type: FRAME_READY, connId: 41235 });
    expect(decoded[1]?.payload.toString('utf8')).toBe('hello-colab');

    const badHdr = Buffer.alloc(9);
    badHdr.writeUInt8(FRAME_DATA, 0);
    badHdr.writeUInt32BE(1, 1);
    badHdr.writeUInt32BE(5 * 1024 * 1024, 5);
    expect(() => new BridgeFrameDecoder().push(Buffer.concat([BRIDGE_MAGIC, badHdr]))).toThrow(/too large/);
  });

  it('keeps valid Python syntax in updateWatchdogConfig', () => {
    const execSrc = fs.readFileSync(path.resolve(__dirname, '../src/watchdogScripts.ts'), 'utf8');
    expect(execSrc).not.toMatch(/except Exception:\r?\n\s+try:\r?\n\s+with open/);

  });

  it('enforces strict SlotLock mutual exclusion and unblocks readers on writer timeout', async () => {
    const lock = new SlotLock();
    let activeReaders = 0;
    let writerActive = false;
    let violation = false;
    const r1 = lock.acquireRead(async () => {
      activeReaders++;
      if (writerActive) violation = true;
      await new Promise((res) => setTimeout(res, 30));
      activeReaders--;
    });
    const w = lock.acquireWrite(async () => {
      writerActive = true;
      if (activeReaders > 0) violation = true;
      await new Promise((res) => setTimeout(res, 25));
      writerActive = false;
    });
    const r2 = (async () => {
      await new Promise((res) => setTimeout(res, 30));
      await lock.acquireRead(async () => {
        activeReaders++;
        if (writerActive) violation = true;
        await new Promise((res) => setTimeout(res, 10));
        activeReaders--;
      });
    })();
    await Promise.all([r1, w, r2]);
    expect(violation).toBe(false);

    let holdDone!: () => void;
    const hold = lock.acquireRead(() => new Promise<void>((res) => { holdDone = res; }));
    const timedOutWrite = lock.acquireWrite(async () => {}, 25).catch(() => 'timeout');
    const queuedRead = lock.acquireRead(async () => 'reader-ok');
    expect(await timedOutWrite).toBe('timeout');
    expect(await queuedRead).toBe('reader-ok');
    holdDone();
    await hold;
  });

  it('prevents shell injection in SHA-256 verification and strips ANSI in Drive errors', () => {
    const cmd = buildRemoteSha256VerifyCmd('a'.repeat(64), '/content/loras/$(whoami)_`id`_$HOME.safetensors');
    expect(cmd).toContain("printf '%s  %s\\n'");
    expect(cmd).toContain(shellQuote('/content/loras/$(whoami)_`id`_$HOME.safetensors'));
    const msg = formatDriveMountError('\x1b[31mHTTP 400 credential propagation failed\x1b[0m', 'user@example.com');
    expect(msg).not.toContain('\x1b[');
    expect(msg).toContain('user@example.com');
  });
});

describe('P04 accountRouter contract & cooldown tracker', () => {
  const vectors: { id: string; input: AccountRoutingInput; expectedId: string | null; expectedSwitched: boolean }[] = [
    {
      id: 'keep-healthy-preferred',
      input: { accounts: [{ id: 'acct-alpha', balanceCu: 20, activeSessions: 0 }, { id: 'acct-beta', balanceCu: 80, activeSessions: 0 }], minBalanceCu: 5, maxConcurrentPerAccount: 1, preferredAccountId: 'acct-alpha', nowMs: NOW_MS },
      expectedId: 'acct-alpha', expectedSwitched: false,
    },
    {
      id: 'switch-low-balance-below-floor',
      input: { accounts: [{ id: 'acct-alpha', balanceCu: 4.9, activeSessions: 0 }, { id: 'acct-beta', balanceCu: 42.5, activeSessions: 0 }, { id: 'acct-gamma', balanceCu: 18, activeSessions: 0 }], minBalanceCu: 5, maxConcurrentPerAccount: 2, preferredAccountId: 'acct-alpha', nowMs: NOW_MS },
      expectedId: 'acct-beta', expectedSwitched: true,
    },
    {
      id: 'switch-low-balance-at-floor',
      input: { accounts: [{ id: 'acct-alpha', balanceCu: 5.0, activeSessions: 0 }, { id: 'acct-beta', balanceCu: 12.0, activeSessions: 0 }], minBalanceCu: 5, maxConcurrentPerAccount: 1, preferredAccountId: 'acct-alpha', nowMs: NOW_MS },
      expectedId: 'acct-beta', expectedSwitched: true,
    },
    {
      id: 'reject-unknown-balance-null',
      input: { accounts: [{ id: 'acct-alpha', balanceCu: null, activeSessions: 0 }, { id: 'acct-beta', balanceCu: 15.0, activeSessions: 0 }], minBalanceCu: 5, maxConcurrentPerAccount: 1, preferredAccountId: 'acct-alpha', nowMs: NOW_MS },
      expectedId: 'acct-beta', expectedSwitched: true,
    },
    {
      id: 'all-unknown-balance-fail-closed',
      input: { accounts: [{ id: 'acct-alpha', balanceCu: null, activeSessions: 0 }, { id: 'acct-beta', balanceCu: null, activeSessions: 0 }], minBalanceCu: 5, maxConcurrentPerAccount: 1, preferredAccountId: 'acct-alpha', nowMs: NOW_MS },
      expectedId: null, expectedSwitched: false,
    },
    {
      id: 'skip-active-412-cooldown',
      input: { accounts: [{ id: 'acct-alpha', balanceCu: 100, activeSessions: 0, cooldownUntilMs: NOW_MS + 60_000 }, { id: 'acct-beta', balanceCu: 25, activeSessions: 0, cooldownUntilMs: NOW_MS - 1 }], minBalanceCu: 5, maxConcurrentPerAccount: 1, preferredAccountId: 'acct-alpha', nowMs: NOW_MS },
      expectedId: 'acct-beta', expectedSwitched: true,
    },
    {
      id: 'skip-concurrency-limit',
      input: { accounts: [{ id: 'acct-alpha', balanceCu: 120, activeSessions: 2 }, { id: 'acct-beta', balanceCu: 30, activeSessions: 1 }], minBalanceCu: 5, maxConcurrentPerAccount: 2, preferredAccountId: 'acct-alpha', nowMs: NOW_MS },
      expectedId: 'acct-beta', expectedSwitched: true,
    },
    {
      id: 'all-ineligible-fail-closed',
      input: { accounts: [{ id: 'acct-alpha', balanceCu: 2, activeSessions: 0 }, { id: 'acct-beta', balanceCu: 50, activeSessions: 1 }, { id: 'acct-gamma', balanceCu: 60, activeSessions: 0, cooldownUntilMs: NOW_MS + 30_000 }], minBalanceCu: 5, maxConcurrentPerAccount: 1, preferredAccountId: 'acct-alpha', nowMs: NOW_MS },
      expectedId: null, expectedSwitched: false,
    },
    {
      id: 'reject-stale-balance-usage',
      input: { accounts: [{ id: 'acct-alpha', balanceCu: 90, activeSessions: 0, usageStale: true }, { id: 'acct-beta', balanceCu: 22, activeSessions: 0, usageStale: false }], minBalanceCu: 5, maxConcurrentPerAccount: 1, preferredAccountId: 'acct-alpha', nowMs: NOW_MS },
      expectedId: 'acct-beta', expectedSwitched: true,
    },
    {
      id: 'cold-select-no-preferred',
      input: { accounts: [{ id: 'acct-alpha', balanceCu: 24, activeSessions: 0 }, { id: 'acct-beta', balanceCu: 71.5, activeSessions: 0 }], minBalanceCu: 5, maxConcurrentPerAccount: 1, nowMs: NOW_MS },
      expectedId: 'acct-beta', expectedSwitched: false,
    },
    {
      id: 'unknown-preferred-selects-best-known',
      input: { accounts: [{ id: 'acct-alpha', balanceCu: 18, activeSessions: 0 }, { id: 'acct-beta', balanceCu: 64, activeSessions: 0 }], minBalanceCu: 5, maxConcurrentPerAccount: 1, preferredAccountId: 'acct-unknown', nowMs: NOW_MS },
      expectedId: 'acct-beta', expectedSwitched: true,
    },
  ];

  for (const vec of vectors) {
    it(`routing vector: ${vec.id}`, () => {
      const res = selectBestAccount(vec.input);
      expect(res.accountId).toBe(vec.expectedId);
      expect(res.switched).toBe(vec.expectedSwitched);
      expect(res.reason.length).toBeGreaterThan(0);
      assertSwitchedEquation(res, vec.input);
    });
  }

  it('rejects non-finite/negative balances, respects stickyPreferred=false, tie-breakers, excludeAccountIds, and authInvalid', () => {
    const badBalances = selectBestAccount({
      accounts: [
        { id: 'acct-nan', balanceCu: Number.NaN, activeSessions: 0 },
        { id: 'acct-inf', balanceCu: Number.POSITIVE_INFINITY, activeSessions: 0 },
        { id: 'acct-neg', balanceCu: -1, activeSessions: 0 },
        { id: 'acct-auth', balanceCu: 100, activeSessions: 0, authInvalid: true },
        { id: 'acct-ex', balanceCu: 100, activeSessions: 0 },
      ],
      minBalanceCu: 0, maxConcurrentPerAccount: 2, excludeAccountIds: ['acct-ex'], nowMs: NOW_MS,
    });
    expect(badBalances.accountId).toBeNull();
    expect(badBalances.switched).toBe(false);
    expect(badBalances.rejected).toEqual([
      { id: 'acct-nan', code: 'balance_unknown' },
      { id: 'acct-inf', code: 'balance_unknown' },
      { id: 'acct-neg', code: 'balance_unknown' },
      { id: 'acct-auth', code: 'auth_invalid' },
      { id: 'acct-ex', code: 'excluded' },
    ]);

    const nonSticky = selectBestAccount({
      accounts: [{ id: 'acct-alpha', balanceCu: 20, activeSessions: 0 }, { id: 'acct-beta', balanceCu: 80, activeSessions: 0 }],
      minBalanceCu: 5, maxConcurrentPerAccount: 1, preferredAccountId: 'acct-alpha', stickyPreferred: false, nowMs: NOW_MS,
    });
    expect(nonSticky.accountId).toBe('acct-beta');
    expect(nonSticky.switched).toBe(true);

    const tieSessions = selectBestAccount({
      accounts: [{ id: 'acct-a', balanceCu: 50, activeSessions: 1 }, { id: 'acct-b', balanceCu: 50, activeSessions: 0 }],
      minBalanceCu: 5, maxConcurrentPerAccount: 2, stickyPreferred: false, nowMs: NOW_MS,
    });
    expect(tieSessions.accountId).toBe('acct-b');

    const tieLex = selectBestAccount({
      accounts: [{ id: 'acct-z', balanceCu: 50, activeSessions: 0 }, { id: 'acct-b', balanceCu: 50, activeSessions: 0 }],
      minBalanceCu: 5, maxConcurrentPerAccount: 2, stickyPreferred: false, nowMs: NOW_MS,
    });
    expect(tieLex.accountId).toBe('acct-b');
  });

  it('tracks 412/503 cooldowns monotonically and validates routing input', () => {
    let clock = NOW_MS;
    const tracker = new AccountCooldownTracker({ now: () => clock });
    const e412 = tracker.markCooldown('acct-alpha', '412_limit');
    expect(e412.untilMs).toBe(NOW_MS + DEFAULT_COOLDOWN_412_MS);
    const e503 = tracker.markCooldown('acct-alpha', '503_exhausted');
    expect(e503.untilMs).toBe(NOW_MS + DEFAULT_COOLDOWN_412_MS);
    expect(e503.kind).toBe('412_limit');

    tracker.markCooldown('acct-beta', '503_exhausted');
    expect(tracker.getCooldownUntilMs('acct-beta')).toBe(NOW_MS + DEFAULT_COOLDOWN_503_MS);
    clock += DEFAULT_COOLDOWN_503_MS;
    expect(tracker.getCooldown('acct-beta')).toBeNull();
    expect(Object.keys(tracker.listActiveCooldowns())).toEqual(['acct-alpha']);
    tracker.clearCooldown('acct-alpha');
    expect(tracker.listActiveCooldowns()).toEqual({});

    expect(getTierRecommendedMinBalanceCu('L4')).toBeCloseTo(0.26);
    expect(getTierRecommendedMinBalanceCu('A100', 12)).toBeCloseTo(2);
    expect(() => parseAccountRoutingInput({ accounts: [{ id: '../bad', balanceCu: 10, activeSessions: 0 }], minBalanceCu: 1, maxConcurrentPerAccount: 1 })).toThrow();
    expect(parseAccountRoutingInput({ accounts: [{ id: 'acct-alpha', balanceCu: 10, activeSessions: 0 }], minBalanceCu: 1, maxConcurrentPerAccount: 2 }).minBalanceCu).toBe(1);
  });
});

describe('P04 WslProxyBridge single-flight forceProbe, 10s self-healing & redaction', () => {
  const baseOpts = { distro: 'Ubuntu-Test', pluginRootDir: 'C:\\fake-plugin' };

  it('handles unreachable, invalid URL zero-I/O redaction, TCP failure, and failed post-bridge probe', async () => {
    const u1 = createFakeProxyDeps({});
    const b1 = new WslProxyBridge(u1.deps);
    const r1 = await b1.resolveEffectiveProxy({ ...baseOpts, forceProbe: true });
    expect(r1).toMatchObject({ mode: 'unreachable', networkOk: false, effectiveProxyUrl: '' });
    expect(u1.log.detectCount).toBe(1);

    const u2 = createFakeProxyDeps({});
    const r2 = await new WslProxyBridge(u2.deps).resolveEffectiveProxy({
      ...baseOpts, configuredProxyUrl: 'socks5h://uFake:PASS_TOK@localhost:7890?token=Q_TOK', forceProbe: true,
    });
    expect(r2).toMatchObject({ mode: 'unreachable', networkOk: false, effectiveProxyUrl: '' });
    for (const secret of ['uFake', 'PASS_TOK', 'Q_TOK', 'localhost']) expect(r2.detail).not.toContain(secret);
    expect(u2.log.probes).toHaveLength(0);
    expect(u2.log.tcp).toHaveLength(0);
    expect(u2.log.bridges).toHaveLength(0);

    const u3 = createFakeProxyDeps({ probeGoogleFromWsl: async () => false, isWindowsTcpReachable: async () => false });
    const r3 = await new WslProxyBridge(u3.deps).resolveEffectiveProxy({ ...baseOpts, configuredProxyUrl: 'http://127.0.0.1:7890', forceProbe: true });
    expect(r3.mode).toBe('unreachable');
    expect(u3.log.bridges).toHaveLength(0);

    const u4 = createFakeProxyDeps({
      detectWindowsSystemProxy: async () => 'http://127.0.0.1:7890',
      isWindowsTcpReachable: async () => true,
      ensureBridge: async () => 'http://127.0.0.1:41234',
      probeGoogleFromWsl: async () => false,
    });
    const b4 = new WslProxyBridge(u4.deps);
    const r4 = await b4.resolveEffectiveProxy({ ...baseOpts, forceProbe: true });
    expect(r4).toMatchObject({ mode: 'unreachable', networkOk: false, effectiveProxyUrl: '' });
    expect(b4.getCachedEffectiveProxyUrl()).toBe('');
  });

  it('coalesces regular checks and runs queued explicit rechecks', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const fakeBridged = 'http://127.0.0.1:41235';
    const { deps, log } = createFakeProxyDeps({
      detectWindowsSystemProxy: async () => 'http://127.0.0.1:7890',
      isWindowsTcpReachable: async () => true,
      ensureBridge: async () => { await gate; return fakeBridged; },
      probeGoogleFromWsl: async (_d, p) => p === fakeBridged,
    });
    const bridge = new WslProxyBridge(deps);
    const p1 = bridge.resolveEffectiveProxy(baseOpts);
    const p2 = bridge.resolveEffectiveProxy({ ...baseOpts, forceProbe: true });
    const p3 = bridge.resolveEffectiveProxy({ ...baseOpts, forceProbe: true });
    await flushMicrotasks();
    release();
    const results = await Promise.all([p1, p2, p3]);
    for (const r of results) expect(r).toMatchObject({ mode: 'windows_bridge', effectiveProxyUrl: fakeBridged });
    expect(log.bridges).toHaveLength(2);
    expect(log.detectCount).toBe(2);
  });

  it('self-heals once on port change (7890 -> 7891) within 10s window, respects isBridgeAlive, and cleans up on stop()', async () => {
    let clock = NOW_MS;
    let alive = true;
    let winPort = 7890;
    let bridgePort = 41240;
    const stateChanges: ProxyResolution[] = [];
    const sleepCalls: number[] = [];

    const { deps, log } = createFakeProxyDeps({
      detectWindowsSystemProxy: async () => `https=http://userX:PASS_X@127.0.0.1:${winPort}/p?tok=Q_X#f`,
      isWindowsTcpReachable: async (_h, p) => alive && p === winPort,
      ensureBridge: async (_d, _r, up) => (alive && up.port === winPort ? `http://127.0.0.1:${bridgePort++}` : null),
      probeGoogleFromWsl: async (_d, p) => Boolean(alive && p?.startsWith('http://127.0.0.1:412')),
      isBridgeAlive: () => alive,
      reconnectBackoffMs: [1000, 2000, 4000],
      maxHealWindowMs: 10_000,
      now: () => clock,
      sleep: async (ms) => { sleepCalls.push(ms); clock += ms; },
      onStateChanged: (r) => stateChanges.push(r),
    });
    const bridge = new WslProxyBridge(deps);
    const initial = await bridge.resolveEffectiveProxy(baseOpts);
    expect(initial).toMatchObject({ mode: 'windows_bridge', upstreamProxy: 'http://127.0.0.1:7890', effectiveProxyUrl: 'http://127.0.0.1:41240' });
    expect(initial.detail).not.toContain('PASS_X');
    expect(initial.detail).not.toContain('Q_X');

    // Cache hit when bridge is alive
    await bridge.resolveEffectiveProxy(baseOpts);
    expect(log.bridges).toHaveLength(1);

    // Simulate proxy restarting on port 7891 and concurrent failure reports
    winPort = 7891;
    alive = true;
    const bridgesBeforeHeal = log.bridges.length;
    const [h1, h2] = await Promise.all([bridge.reportNetworkFailure(), bridge.reportNetworkFailure()]);
    expect(h1).toMatchObject({ mode: 'windows_bridge', networkOk: true, upstreamProxy: 'http://127.0.0.1:7891', effectiveProxyUrl: 'http://127.0.0.1:41241' });
    expect(h2).toEqual(h1);
    expect(log.bridges).toHaveLength(bridgesBeforeHeal + 1);
    expect(clock - NOW_MS).toBeLessThanOrEqual(10_000);
    expect(sleepCalls).toEqual([1000]);
    expect(stateChanges).toHaveLength(1);
    expect(bridge.getCachedEffectiveProxyUrl()).toBe('http://127.0.0.1:41241');

    // stop() cancels pending healing backoff and leaves empty cache
    alive = false;
    let healAborted = false;
    const abortBridge = new WslProxyBridge({
      ...deps,
      sleep: async (_ms, signal) => new Promise<void>((_res, rej) => {
        signal?.addEventListener('abort', () => { healAborted = true; rej(new Error('aborted')); }, { once: true });
      }),
    });
    const healPromise = abortBridge.reportNetworkFailure(baseOpts);
    await flushMicrotasks();
    abortBridge.stop();
    expect(await healPromise).toBeNull();
    expect(healAborted).toBe(true);
    expect(abortBridge.getCachedEffectiveProxyUrl()).toBe('');
  });
});

describe('P04 provisioner, ledger anti-overwrite, cancel & auto-switch', () => {
  it('returns the committed receipt despite throwing or rejecting observers and replays without buying again', async () => {
    const notifyFailure = new Error('observer failure');
    const onChange = vi.fn(() => { throw notifyFailure; });
    const onEvent = vi.fn(async ({ stage }: { stage: string }) => {
      if (stage === 'allocated') throw notifyFailure;
    });
    const onReady = vi.fn((event: { stage: string }) => {
      if (event.stage === 'ready') throw notifyFailure;
      return onEvent(event);
    });
    const allocate = vi.fn(async () => ({
      ok:true, exitCode:0, stdout:'STELAXIS_STATE_EP:observer-vm\n', stderr:'',
    }));
    const h = createProvisionerHarness({
      prefix: 'observer-ready-',
      assignmentsByRound: (_owner, round) => round > 1
        ? [{endpoint:'observer-vm', accelerator:'', variant:'unknown', shape:'STD', proxyHost:null}] : [],
      extraDeps: {
        onChange,
        runWslScript: allocate,
      },
    });
    const req: ColabAcquireRequest = {hardware:'L4', sessionName:'observer-vm', idempotencyKey:'key-observer', autoRetry:false};
    await expect(h.provisioner.acquire(req, onReady)).resolves.toMatchObject({
      endpoint:'observer-vm', accountId:ACCT_ALPHA.id, hardware:'L4', reused:false,
    });
    expect(onReady.mock.calls.some(([event]) => event.stage === 'ready')).toBe(true);
    expect(onEvent.mock.calls.some(([event]) => event.stage === 'allocated')).toBe(true);
    expect(onChange.mock.calls.length).toBeGreaterThan(1);
    expect(h.provisioner.listActiveTasks()).toEqual([]);
    expect(h.ledger.getManaged('observer-vm', ACCT_ALPHA.id)?.idempotencyKey).toBe('key-observer');
    await expect(h.provisioner.acquire(req, onReady)).resolves.toMatchObject({endpoint:'observer-vm', reused:true});
    expect(allocate).toHaveBeenCalledTimes(1);
    expect(h.getPatchCalls()).toBe(1);
    expect(h.stopped).toEqual([]);
  });

  it('returns the original allocation error and removes the task even when change observers throw', async () => {
    const failure = new Error('fixture patch failure');
    const h = createProvisionerHarness({
      prefix:'observer-failure-',
      extraDeps:{
        onChange:() => { throw new Error('observer must not replace failure'); },
        runPatchScript:async () => { throw failure; },
      },
    });
    await expect(h.provisioner.acquire({hardware:'L4',autoRetry:false}, () => {})).rejects.toBe(failure);
    expect(h.provisioner.listActiveTasks()).toEqual([]);
    expect(h.wslLog).toEqual([]);
    expect(h.ledger.listManaged()).toEqual([]);
  });

  it('reuses same-account managed session at cap with zero colab new; rejects cross-account reuse (404)', async () => {
    const h = createProvisionerHarness({ prefix: 'p04-reuse-' });
    h.ledger.updateDefaults({ maxConcurrentSessions: 1 });
    h.ledger.upsertManaged(makeManaged());
    // Balance null on reuse MUST NOT block reusing an already-running session
    h.usages[ACCT_ALPHA.id] = makeUsage(ACCT_ALPHA.id, null);

    expect(await h.provisioner.validateStartPreconditions({ hardware: 'L4', reuseSession: 'stelaxis-l4-reuse' })).toEqual({ ok: true });
    const events: string[] = [];
    const sess = await h.provisioner.acquire({ hardware: 'L4', reuseSession: 'stelaxis-l4-reuse', autoSwitchAccount: true }, (e) => events.push(e.stage));
    expect(sess).toMatchObject({ reused: true, accountId: ACCT_ALPHA.id, endpoint: 'm-s-fake-alpha-01', accountEmail: ACCT_ALPHA.email });
    expect(events).toEqual(['ready']);
    expect(h.wslLog).toHaveLength(0);
    expect(h.getPatchCalls()).toBe(0);
    expect(h.exec.log.probeCalls).toBe(0);
    expect(h.exec.log.watchdogCalls).toBe(0);

    const cross = createProvisionerHarness({ prefix: 'p04-reuse-x-', saved: [ACCT_ALPHA, ACCT_BETA], activeAccountId: ACCT_BETA.id });
    cross.ledger.upsertManaged(makeManaged({ accountId: ACCT_ALPHA.id }));
    const preCross = await cross.provisioner.validateStartPreconditions({ hardware: 'L4', reuseSession: 'stelaxis-l4-reuse' });
    expect(preCross.ok).toBe(false);
    if (!preCross.ok) expect(preCross.status).toBe(404);
    await expect(cross.provisioner.acquire({ hardware: 'L4', reuseSession: 'stelaxis-l4-reuse' }, () => {})).rejects.toThrow(/找不到可复用的会话/);
    expect(cross.wslLog).toHaveLength(0);
  });

  it('prevents duplicate sessionName overwrite in ledger & provisioner while isolating same name across accounts', async () => {
    const h = createProvisionerHarness({ prefix: 'p04-dup-' });
    h.ledger.updateDefaults({ maxConcurrentSessions: 3 });
    h.ledger.upsertManaged(makeManaged({ name: 'same-name', accountId: ACCT_ALPHA.id, endpoint: 'm-s-ep-1' }));

    // Direct ledger guard refuses silently overwriting a different endpoint
    expect(() => h.ledger.upsertManaged(makeManaged({ name: 'same-name', accountId: ACCT_ALPHA.id, endpoint: 'm-s-ep-2' }))).toThrow(/拒绝覆盖以免漏计费/);
    expect(h.ledger.listManaged()).toHaveLength(1);
    expect(h.ledger.listManaged()[0]?.endpoint).toBe('m-s-ep-1');

    // Same name on a DIFFERENT account stays strictly isolated
    h.ledger.upsertManaged(makeManaged({ name: 'same-name', accountId: ACCT_BETA.id, endpoint: 'm-s-ep-beta' }));
    expect(h.ledger.listManaged()).toHaveLength(2);
    expect(h.ledger.getManaged('same-name', ACCT_ALPHA.id)?.endpoint).toBe('m-s-ep-1');
    expect(h.ledger.getManaged('same-name', ACCT_BETA.id)?.endpoint).toBe('m-s-ep-beta');

    // Provisioner rejects duplicate sessionName on same account without reuseSession (409, zero colab new)
    const preDup = await h.provisioner.validateStartPreconditions({ hardware: 'L4', sessionName: 'same-name' });
    expect(preDup.ok).toBe(false);
    if (!preDup.ok) expect(preDup.status).toBe(409);
    await expect(h.provisioner.acquire({ hardware: 'L4', sessionName: 'same-name', autoRetry: false }, () => {})).rejects.toThrow(/已存在同名活跃会话/);
    expect(h.wslLog).toHaveLength(0);
  });

  it('fails closed for unknown/unadopted/orphan identity, active-account switch in slotLock, and fresh null/stale/low balance', async () => {
    const noAcc = createProvisionerHarness({ prefix: 'p04-noacc-', saved: [], activeAccountId: null });
    expect((await noAcc.provisioner.validateStartPreconditions({ hardware: 'L4' })).ok).toBe(false);
    await expect(noAcc.provisioner.acquire({ hardware: 'L4' }, () => {})).rejects.toThrow(/未登录或未激活/);

    const unadopted = createProvisionerHarness({
      prefix: 'p04-unadopted-',
      activeAccountId: null,
      syncSlotStatusImpl: async () => ({
        ok: true, keyringAvailable: true, hasToken: true, activeAccountId: null,
        slotEmail: 'stranger@example.invalid', unadoptedEmail: 'stranger@example.invalid',
        recoveredPendingAdd: false, legacyTokenPresent: false,
      }),
    });
    expect((await unadopted.provisioner.validateStartPreconditions({ hardware: 'L4' })).ok).toBe(false);
    expect(unadopted.accounts.log.syncCalls).toBe(1);
    await expect(unadopted.provisioner.acquire({ hardware: 'L4' }, () => {})).rejects.toThrow(/未登录或未激活/);

    const orphan = createProvisionerHarness({ prefix: 'p04-orphan-', activeAccountId: 'acct-ghost' });
    await expect(orphan.provisioner.acquire({ hardware: 'T4' }, () => {})).rejects.toThrow(/未登录或未激活/);

    // AccountStore.syncSlotStatus never auto-adopts unmatched token
    const storeDir = makeTempDir('p04-slot-');
    const realStore = new AccountStore({
      dataDir: storeDir, pluginRootDir: 'C:\\fake-plugin', getDistro: () => 'Ubuntu-Test',
      getColabPath: () => '', getPythonPath: () => '', keepalive: new WslHostKeepalive(),
    });
    realStore.callHelper = (async () => ({
      ok: true,
      data: { has_token: true, email: 'unknown@example.invalid', matches: null, pending_add: false },
    })) as AccountStore['callHelper'];
    const st = await realStore.syncSlotStatus();
    expect(st.activeAccountId).toBeNull();
    expect(st.unadoptedEmail).toBe('unknown@example.invalid');
    realStore.dispose();

    // V3 §07: an account with no successful refresh is unknown until proved current.
    const trackerLedger = new ColabLedgerStore(makeTempDir('p04-usage-'));
    const tracker = new UsageTracker(createFakeAccounts({}).store, trackerLedger, 'stelaxis.provider-colab', () => {});
    const built = tracker.buildAccountsAndSessions();
    expect(built.accounts[0]?.balanceCu).toBeNull();
    expect(built.accounts[0]).toMatchObject({ usageStale: true, stale: true, usageUpdatedAt: null });
    tracker.dispose();

    // Pre-alloc balance guards reject null, stale, and <= minBalanceCu
    const bal = createProvisionerHarness({ prefix: 'p04-bal-', usages: { [ACCT_ALPHA.id]: makeUsage(ACCT_ALPHA.id, null) } });
    bal.ledger.updateDefaults({ minBalanceCu: 5 });
    expect((await bal.provisioner.validateStartPreconditions({ hardware: 'L4' })).ok).toBe(false);
    await expect(bal.provisioner.acquire({ hardware: 'L4' }, () => {})).rejects.toThrow(/余额未知或已过期/);
    bal.usages[ACCT_ALPHA.id] = makeUsage(ACCT_ALPHA.id, 50, { stale: true });
    await expect(bal.provisioner.acquire({ hardware: 'L4' }, () => {})).rejects.toThrow(/余额未知或已过期/);
    bal.usages[ACCT_ALPHA.id] = makeUsage(ACCT_ALPHA.id, 5.0);
    await expect(bal.provisioner.acquire({ hardware: 'L4' }, () => {})).rejects.toThrow(/不足或触及保底下限/);
    expect(bal.wslLog).toHaveLength(0);

    // Active account switch right before slotLock runs colab new must abort cleanly
    let switchRef!: { state: { activeAccountId: string | null } };
    const mid = createProvisionerHarness({
      prefix: 'p04-midswitch-',
      saved: [ACCT_ALPHA, ACCT_BETA],
      assignmentsByRound: () => {
        switchRef.state.activeAccountId = ACCT_BETA.id;
        return [];
      },
    });
    switchRef = mid.accounts;
    await expect(mid.provisioner.acquire({ hardware: 'L4', autoRetry: false }, () => {})).rejects.toThrow(/活跃 Google 账号已切换/);
    expect(mid.wslLog).toHaveLength(0);
    expect(mid.ledger.listManaged()).toHaveLength(0);
  });

  it('aborts immediately on AbortSignal (pre, mid-alloc orphan reap, post-alloc GPU probe) without waiting 10s', async () => {
    const pre = createProvisionerHarness({ prefix: 'p04-preabort-' });
    const preCtrl = new AbortController();
    preCtrl.abort();
    await expect(pre.provisioner.acquire({ hardware: 'L4' }, () => {}, preCtrl.signal)).rejects.toThrow(/开卡已取消/);
    expect(pre.wslLog).toHaveLength(0);

    // Mid-allocation abort with orphanReapGraceMs=10_000 must still settle immediately via sleepAbortable
    const midCtrl = new AbortController();
    const mid = createProvisionerHarness({
      prefix: 'p04-midabort-',
      assignmentsByRound: (_id, round) =>
        round === 1 ? [] : [{ endpoint: 'm-s-orphan-01', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null }],
      extraDeps: {
        orphanReapGraceMs: 10_000,
        runWslScript: async (_d, script, opts) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:m-s-orphan-01\n', stderr: '' };
          }
          return new Promise((resolve) => {
            opts?.signal?.addEventListener('abort', () => resolve({ ok: false, exitCode: -1, stdout: '', stderr: '操作已取消' }), { once: true });
            queueMicrotask(() => midCtrl.abort());
          });
        },
      },
    });
    const t0 = Date.now();
    await expect(mid.provisioner.acquire({ hardware: 'L4', maxAttempts: 3 }, () => {}, midCtrl.signal)).rejects.toThrow(/开卡已取消/);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(mid.ledger.listManaged()).toHaveLength(0);
    expect(mid.provisioner.listActiveTasks()).toHaveLength(0);
    expect(mid.accounts.log.helperCalls.some((c) => c.op === 'unassign' && c.args[1] === 'm-s-orphan-01')).toBe(true);

    // Post-allocation cancel during GPU probe calls onStopSession exactly once
    const postCtrl = new AbortController();
    const post = createProvisionerHarness({
      prefix: 'p04-postabort-',
      assignmentsByRound: (_id, round) =>
        round === 1 ? [] : [{ endpoint: 'm-s-new-01', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null }],
      execOverrides: {
        runDirectPython: async () => { postCtrl.abort(); return { ok: true, exitCode: 0, stdout: 'STELAXIS_GPU:NVIDIA L4, 23034', stderr: '' }; },
      },
      extraDeps: {
        runWslScript: async (_d, script) => ({
          ok: true,
          exitCode: 0,
          stdout: script.includes('STELAXIS_STATE_EP:') ? 'STELAXIS_STATE_EP:m-s-new-01\n' : 'created',
          stderr: '',
        }),
      },
    });
    await expect(post.provisioner.acquire({ hardware: 'L4', sessionName: 'cancel-probe' }, () => {}, postCtrl.signal)).rejects.toThrow(/开卡已取消/);
    expect(post.stopped).toHaveLength(1);
    expect(post.stopped[0]?.endpoint).toBe('m-s-new-01');
    expect(post.ledger.listManaged()).toHaveLength(0);
  });

  it('stops on unconfirmed endpoint, marks 412 cooldown, queues 503 without duplicating, serializes concurrency, and deduplicates idempotencyKey', async () => {
    const unconf = createProvisionerHarness({
      prefix: 'p04-unconf-',
      extraDeps: {
        runWslScript: async (_d, script) => ({ ok: true, exitCode: 0, stdout: script.includes('STELAXIS_STATE_EP:') ? '' : 'ok', stderr: '' }),
      },
    });
    await expect(unconf.provisioner.acquire({ hardware: 'L4', maxAttempts: 5 }, () => {})).rejects.toThrow(/已停止重试以防重复开卡/);
    expect(unconf.ledger.listManaged()).toHaveLength(0);

    vi.useFakeTimers();
    const cooldowns = new AccountCooldownTracker({ now: () => Date.now() });
    let mode: '412' | '503' = '412';
    let calls = 0;
    let assign503 = 0;
    const seenNames: string[] = [];
    const retryH = createProvisionerHarness({
      prefix: 'p04-retry-',
      assignmentsByRound: () => {
        if (mode !== '503') return [];
        assign503 += 1;
        return assign503 >= 3
          ? [{ endpoint: 'm-s-503-ok', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: '8080-m-s-503-ok.us-west1.prod.r.colab.dev' }]
          : [];
      },
      extraDeps: {
        cooldowns,
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            return { ok: true, exitCode: 0, stdout: mode === '503' ? 'STELAXIS_STATE_EP:m-s-503-ok\n' : '', stderr: '' };
          }
          calls += 1;
          const m = script.replaceAll("'\\''", "'").match(/'new' '-s' '([^']+)'/);
          if (m?.[1]) seenNames.push(m[1]);
          if (mode === '412') return { ok: false, exitCode: 1, stdout: '', stderr: 'TooManyAssignmentsError: capacity limit' };
          if (calls === 2) return { ok: false, exitCode: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' };
          return { ok: true, exitCode: 0, stdout: 'ready', stderr: '' };
        },
      },
    });
    await expect(retryH.provisioner.acquire({ hardware: 'L4', maxAttempts: 4 }, () => {})).rejects.toThrow(/TooManyAssignmentsError/);
    expect(calls).toBe(1);
    expect(cooldowns.getCooldown(ACCT_ALPHA.id, Date.now(), 'L4')?.kind).toBe('412_limit');

    const until = cooldowns.getCooldown(ACCT_ALPHA.id, Date.now(), 'L4')!.untilMs;
    await vi.advanceTimersByTimeAsync(until - Date.now() - 1);
    await expect(retryH.provisioner.acquire({ hardware: 'L4', maxAttempts: 4 }, () => {})).rejects.toThrow(/冷却/);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(cooldowns.getCooldown(ACCT_ALPHA.id, Date.now(), 'L4')).toBeNull();
    mode = '503';
    assign503 = 0;
    const events: string[] = [];
    const p503 = retryH.provisioner.acquire({ hardware: 'L4', sessionName: 'queue-ok', maxAttempts: 2, retryIntervalSec: 5 }, (e) => events.push(e.stage));
    await vi.advanceTimersByTimeAsync(7500);
    const s503 = await p503;
    expect(s503.endpoint).toBe('m-s-503-ok');
    expect(seenNames.slice(1)).toEqual(['queue-ok', 'queue-ok-r2']);
    expect(events).toContain('queued');
    vi.useRealTimers();

    // Verify sleepAbortable interrupts 10_000ms wait immediately
    const sleepCtrl = new AbortController();
    const sleepT0 = Date.now();
    const sleepPromise = sleepAbortable(10_000, sleepCtrl.signal);
    queueMicrotask(() => sleepCtrl.abort());
    await expect(sleepPromise).rejects.toThrow(/操作已取消/);
    expect(Date.now() - sleepT0).toBeLessThan(1000);

    // Concurrent acquire serialization & idempotencyKey dedup
    let inFlight = 0;
    let maxInFlight = 0;
    let newCalls = 0;
    const gate = createProvisionerHarness({
      prefix: 'p04-gate-',
      extraDeps: {
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            const ep = script.includes("'gate-2'") ? 'm-s-g2' : 'm-s-g1';
            return { ok: true, exitCode: 0, stdout: `STELAXIS_STATE_EP:${ep}\n`, stderr: '' };
          }
          newCalls += 1;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await flushMicrotasks();
          inFlight -= 1;
          return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' };
        },
      },
      assignmentsByRound: (_id, round) => {
        const list: RemoteAssignment[] = [];
        if (round >= 2) list.push({ endpoint: 'm-s-g1', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null });
        if (round >= 4) list.push({ endpoint: 'm-s-g2', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null });
        return list;
      },
    });
    gate.ledger.updateDefaults({ maxConcurrentSessions: 2 });
    const [r1, r2, r3] = await Promise.allSettled([
      gate.provisioner.acquire({ hardware: 'L4', sessionName: 'gate-1', autoRetry: false }, () => {}),
      gate.provisioner.acquire({ hardware: 'L4', sessionName: 'gate-2', autoRetry: false }, () => {}),
      gate.provisioner.acquire({ hardware: 'L4', sessionName: 'gate-3', autoRetry: false }, () => {}),
    ]);
    expect(r1.status).toBe('fulfilled');
    expect(r2.status).toBe('fulfilled');
    expect(r3.status).toBe('rejected');
    expect(maxInFlight).toBe(1);
    expect(newCalls).toBe(2);

    let idemCalls = 0;
    const idem = createProvisionerHarness({
      prefix: 'p04-idem-',
      assignmentsByRound: (_id, round) =>
        round >= 2 ? [{ endpoint: 'm-s-idem-1', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null }] : [],
      extraDeps: {
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:m-s-idem-1\n', stderr: '' };
          }
          idemCalls += 1;
          await flushMicrotasks();
          return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' };
        },
      },
    });
    const [i1, i2] = await Promise.all([
      idem.provisioner.acquire({ hardware: 'L4', sessionName: 'idem-s', idempotencyKey: 'req-001', autoRetry: false }, () => {}),
      idem.provisioner.acquire({ hardware: 'L4', sessionName: 'idem-s', idempotencyKey: 'req-001', autoRetry: false }, () => {}),
    ]);
    const i3 = await idem.provisioner.acquire({ hardware: 'L4', sessionName: 'idem-s', idempotencyKey: 'req-001', autoRetry: false }, () => {});
    expect(idemCalls).toBe(1);
    expect(i1.endpoint).toBe('m-s-idem-1');
    expect(i2.endpoint).toBe('m-s-idem-1');
    expect(i3.reused).toBe(true);
    expect(i3.endpoint).toBe('m-s-idem-1');
  });

  it('uses preflight account selection and preserves a provider-imposed 412 limit', async () => {
    const switchedTo: string[] = [];
    let tunnels = [{ localPort: 8188, remotePort: 8188, url: 'http://127.0.0.1:8188', sessionName: 's1', state: 'up' as const }];
    const blocked = createProvisionerHarness({
      prefix: 'p04-sw-block-',
      saved: [ACCT_ALPHA, ACCT_BETA],
      usages: { [ACCT_ALPHA.id]: makeUsage(ACCT_ALPHA.id, 2.0), [ACCT_BETA.id]: makeUsage(ACCT_BETA.id, 80.0) },
      extraDeps: {
        listActiveTunnels: () => tunnels,
        switchAccount: async (id) => { switchedTo.push(id); return ACCT_BETA; },
      },
    });
    blocked.ledger.updateDefaults({ minBalanceCu: 5 });
    const preBlock = await blocked.provisioner.validateStartPreconditions({ hardware: 'L4', autoSwitchAccount: true });
    expect(preBlock.ok).toBe(false);
    if (!preBlock.ok) expect(preBlock.status).toBe(409);
    await expect(blocked.provisioner.acquire({ hardware: 'L4', autoSwitchAccount: true }, () => {})).rejects.toThrow(/活跃端口转发隧道/);
    expect(switchedTo).toHaveLength(0);

    // Without active tunnels, low balance switches automatically and provisions on acct-beta
    tunnels = [];
    let switchRef!: { state: { activeAccountId: string | null } };
    const lowSwitch = createProvisionerHarness({
      prefix: 'p04-sw-low-',
      saved: [ACCT_ALPHA, ACCT_BETA],
      usages: { [ACCT_ALPHA.id]: makeUsage(ACCT_ALPHA.id, 2.0), [ACCT_BETA.id]: makeUsage(ACCT_BETA.id, 80.0) },
      assignmentsByRound: (id, round) =>
        id === ACCT_BETA.id && round >= 2
          ? [{ endpoint: 'm-s-beta-ok', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null }]
          : [],
      extraDeps: {
        listActiveTunnels: () => [],
        switchAccount: async (id) => {
          switchedTo.push(id);
          switchRef.state.activeAccountId = id;
          return ACCT_BETA;
        },
        runWslScript: async (_d, script) => ({
          ok: true,
          exitCode: 0,
          stdout: script.includes('STELAXIS_STATE_EP:') ? 'STELAXIS_STATE_EP:m-s-beta-ok\n' : 'created',
          stderr: '',
        }),
      },
    });
    switchRef = lowSwitch.accounts;
    lowSwitch.ledger.updateDefaults({ minBalanceCu: 5 });
    const sLow = await lowSwitch.provisioner.acquire({ hardware: 'L4', sessionName: 'sw-ok', autoSwitchAccount: true, autoRetry: false }, () => {});
    expect(sLow.accountId).toBe(ACCT_BETA.id);
    expect(sLow.endpoint).toBe('m-s-beta-ok');
    expect(switchedTo).toEqual([ACCT_BETA.id]);

    // 412 marks (accountId, tier) cooldown and rotates to the next healthy eligible account when autoSwitchAccount is enabled
    const cd = new AccountCooldownTracker({ now: () => Date.now() });
    const sw412List: string[] = [];
    let ref412!: { state: { activeAccountId: string | null } };
    let attemptNum = 0;
    const h412 = createProvisionerHarness({
      prefix: 'p04-sw-412-',
      saved: [ACCT_ALPHA, ACCT_BETA],
      usages: { [ACCT_ALPHA.id]: makeUsage(ACCT_ALPHA.id, 50), [ACCT_BETA.id]: makeUsage(ACCT_BETA.id, 80) },
      assignmentsByRound: (id, round) =>
        id === ACCT_BETA.id && round >= 2
          ? [{ endpoint: 'm-s-412-beta', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null }]
          : [],
      extraDeps: {
        orphanReapGraceMs: 0,
        cooldowns: cd,
        listActiveTunnels: () => [],
        switchAccount: async (id) => {
          sw412List.push(id);
          ref412.state.activeAccountId = id;
          return ACCT_BETA;
        },
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            return { ok: true, exitCode: 0, stdout: attemptNum >= 2 ? 'STELAXIS_STATE_EP:m-s-412-beta\n' : '', stderr: '' };
          }
          attemptNum += 1;
          if (attemptNum === 1) return { ok: false, exitCode: 1, stdout: '', stderr: 'TooManyAssignmentsError' };
          return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' };
        },
      },
    });
    ref412 = h412.accounts;
    const s412 = await h412.provisioner.acquire({ hardware: 'L4', autoSwitchAccount: true, autoRetry: false }, () => {});
    expect(s412.accountId).toBe(ACCT_BETA.id);
    expect(s412.endpoint).toBe('m-s-412-beta');
    expect(s412.hardware).toBe('L4');
    expect(attemptNum).toBe(2);
    expect(sw412List).toEqual([ACCT_BETA.id]);
    expect(cd.getCooldown(ACCT_ALPHA.id, Date.now(), 'L4')?.kind).toBe('412_limit');
    ref412.state.activeAccountId = ACCT_ALPHA.id;
    await expect(h412.provisioner.acquire({ hardware: 'L4', autoSwitchAccount: false }, () => {}))
      .rejects.toThrow(/冷却期/);
    expect(attemptNum).toBe(2);
    expect(sw412List).toEqual([ACCT_BETA.id]);

    // User cancel MUST never trigger autoSwitchAccount
    const cancelCtrl = new AbortController();
    const cancelSwitches: string[] = [];
    const hCancel = createProvisionerHarness({
      prefix: 'p04-sw-cancel-',
      saved: [ACCT_ALPHA, ACCT_BETA],
      usages: { [ACCT_ALPHA.id]: makeUsage(ACCT_ALPHA.id, 50), [ACCT_BETA.id]: makeUsage(ACCT_BETA.id, 80) },
      extraDeps: {
        listActiveTunnels: () => [],
        switchAccount: async (id) => { cancelSwitches.push(id); return ACCT_BETA; },
        runWslScript: async (_d, _s, opts) => new Promise((resolve) => {
          opts?.signal?.addEventListener('abort', () => resolve({ ok: false, exitCode: -1, stdout: '', stderr: '操作已取消' }), { once: true });
          queueMicrotask(() => cancelCtrl.abort());
        }),
      },
    });
    await expect(hCancel.provisioner.acquire({ hardware: 'L4', autoSwitchAccount: true } satisfies ColabAcquireRequest, () => {}, cancelCtrl.signal)).rejects.toThrow(/开卡已取消/);
    expect(cancelSwitches).toHaveLength(0);

    // Consecutive 503 cools down failing account and switches once to healthiest remaining account; all-cooling fails closed
    const cd503 = new AccountCooldownTracker({ now: () => Date.now() });
    const sw503: string[] = [];
    let ref503!: { state: { activeAccountId: string | null } };
    let call503 = 0;
    const h503 = createProvisionerHarness({
      prefix: 'p04-sw-503-',
      saved: [ACCT_ALPHA, ACCT_BETA, ACCT_GAMMA],
      usages: {
        [ACCT_ALPHA.id]: makeUsage(ACCT_ALPHA.id, 50),
        [ACCT_BETA.id]: makeUsage(ACCT_BETA.id, 80),
        [ACCT_GAMMA.id]: makeUsage(ACCT_GAMMA.id, 20),
      },
      assignmentsByRound: (id, round) =>
        id === ACCT_BETA.id && round >= 2
          ? [{ endpoint: 'm-s-503-beta', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null }]
          : [],
      extraDeps: {
        cooldowns: cd503,
        maxConsecutive503: 1,
        listActiveTunnels: () => [],
        switchAccount: async (id) => {
          sw503.push(id);
          ref503.state.activeAccountId = id;
          return id === ACCT_BETA.id ? ACCT_BETA : ACCT_GAMMA;
        },
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            return { ok: true, exitCode: 0, stdout: call503 >= 2 ? 'STELAXIS_STATE_EP:m-s-503-beta\n' : '', stderr: '' };
          }
          call503 += 1;
          if (call503 === 1) return { ok: false, exitCode: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' };
          return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' };
        },
      },
    });
    ref503 = h503.accounts;
    const s503Sw = await h503.provisioner.acquire({ hardware: 'L4', autoSwitchAccount: true, retryIntervalSec: 5 }, () => {});
    expect(s503Sw.accountId).toBe(ACCT_BETA.id);
    expect(sw503).toEqual([ACCT_BETA.id]);
    expect(cd503.getCooldown(ACCT_ALPHA.id, Date.now(), 'L4')?.kind).toBe('503_exhausted');

    // All accounts ineligible / cooling with autoSwitchAccount fails closed
    const cdAll = new AccountCooldownTracker({ now: () => Date.now() });
    cdAll.markCooldown(ACCT_ALPHA.id, '412_limit');
    cdAll.markCooldown(ACCT_BETA.id, '412_limit');
    const hAll = createProvisionerHarness({
      prefix: 'p04-sw-none-',
      saved: [ACCT_ALPHA, ACCT_BETA],
      usages: { [ACCT_ALPHA.id]: makeUsage(ACCT_ALPHA.id, 50), [ACCT_BETA.id]: makeUsage(ACCT_BETA.id, 80) },
      extraDeps: { cooldowns: cdAll, listActiveTunnels: () => [], switchAccount: async () => ACCT_BETA },
    });
    await expect(hAll.provisioner.acquire({ hardware: 'L4', autoSwitchAccount: true }, () => {})).rejects.toThrow(/冷却期/);
  });

  it('keeps Keyring namespace, Base64/stdin WSL transport, COLAB_CLI_ASSIGN_RETRIES=0, and dual-layer guards intact', () => {
    const stateExpr = buildAccountStatePathExpr('acct-alpha');
    expect(stateExpr).toBe('"${XDG_DATA_HOME:-$HOME/.local/share}/stelaxis-candidate31/accounts/acct-alpha/sessions.json"');
    expect(stateExpr).not.toContain('/stelaxis/accounts/');
    expect(stateExpr).not.toContain('colab-playground');

    const scriptsDir = path.resolve(__dirname, '../scripts');
    const srcDir = path.resolve(__dirname, '../src');
    expect(fs.readFileSync(path.join(scriptsDir, 'stelaxis_account_vault.py'), 'utf8'))
      .toContain('VAULT_SERVICE = "stelaxis-candidate31"');
    expect(fs.readFileSync(path.join(scriptsDir, 'stelaxis_account_ops.py'), 'utf8'))
      .toContain('os.path.join(xdg_data, VAULT_SERVICE, "accounts")');
    expect(fs.readFileSync(path.join(scriptsDir, 'stelaxis_account_helper.py'), 'utf8')).toContain('stelaxis');
    expect(fs.readFileSync(path.join(scriptsDir, 'stelaxis_proxy_guard.py'), 'utf8')).toContain('Client.assign');
    const watchdogPy = fs.readFileSync(path.join(scriptsDir, 'stelaxis_watchdog.py'), 'utf8');
    expect(watchdogPy).toContain('ProxyHandler({})');
    expect(watchdogPy).toContain('/unassign');
    const wslTransportTs = fs.readFileSync(path.join(srcDir, 'wslTransport.ts'), 'utf8');
    expect(wslTransportTs).toContain('base64 -d');
    expect(wslTransportTs).toContain("bash', '-ls'");
    expect(fs.readFileSync(path.join(srcDir, 'provisionerOps.ts'), 'utf8')).toContain('COLAB_CLI_ASSIGN_RETRIES=0');
  });
});

describe('P04 routes (/pool-summary, /accounts/auto-select, /sessions/start, /api/control/*) & driverPool', () => {
  function setupRouteHarness() {
    const routes = new Map<string, PluginRouteDefinition>();
    const events: unknown[] = [];
    const poolCalls: boolean[] = [];
    const validatedReqs: unknown[] = [];
    const acquiredReqs: unknown[] = [];
    let autoSelectMode: 'ok' | 'conflict' | 'none' = 'ok';
    const baseEnv = {
      wslOk: true, wslDistro: 'Ubuntu-24.04', distros: ['Ubuntu-24.04'],
      shellToolsOk: true, shellToolsDetail: 'ok', cliOk: true, cliVersion: '0.8.1',
      cliPath: '/usr/local/bin/colab', pythonPath: '/usr/bin/python3', cliVersionSupported: true,
      patchOk: true, patchDegraded: false, patchSummary: 'ok', networkOk: true,
      proxyMode: 'windows_bridge' as const, networkDetail: 'ok', uvAvailable: true, pipAvailable: true,
    };
    const baseOverview: ComputeOverview = {
      providerId: 'stelaxis.provider-colab',
      connected: true, canMutate: true, activeAccountId: ACCT_ALPHA.id,
      activeAccountEmail: ACCT_ALPHA.email, totalBalanceCu: 130, totalBurnRateCuPerHour: 1.54,
      accounts: [{ id: ACCT_ALPHA.id, label: ACCT_ALPHA.email, email: ACCT_ALPHA.email, active: true, balanceCu: 50 }],
      sessions: [], forwards: [],
    };
    const makeReq = (
      method: string,
      routePath: string,
      opts?: { query?: Record<string, string | undefined>; body?: unknown },
    ): PluginHttpRequest => ({
      method,
      path: routePath,
      params: {},
      query: opts?.query ?? {},
      headers: {},
      body: opts?.body,
      signal: new AbortController().signal,
    });
    const summary = buildPoolSummary({ env: baseEnv, overview: baseOverview, slotStatus: null });
    const fakeDriver = {
      getOverview: async () => baseOverview,
      getEnvironment: async () => baseEnv,
      getCachedSlotStatus: () => null,
      getSlotStatus: async () => null,
      getPoolSummary: async (fresh = false) => { poolCalls.push(fresh); return summary; },
      getActiveCooldowns: () => ({ [ACCT_ALPHA.id]: { accountId: ACCT_ALPHA.id, kind: '412_limit' as const, untilMs: NOW_MS + 600_000 } }),
      getPendingOAuth: () => null,
      getCliInstallState: () => ({ running: false, method: null, logs: [], ok: null }),
      listActiveProvisions: () => [],
      listRecentlyEnded: () => [],
      getDefaults: () => DEFAULT_COLAB_SETTINGS,
      checkHealth: async () => ({ ok: true, checks: [] }),
      autoSelectAccount: async (opts: { dryRun?: boolean }) => {
        if (autoSelectMode === 'conflict') {
          return { ok: false, status: 409, accountId: ACCT_BETA.id, switched: false, conflictTunnels: 1, reason: '当前存在活跃端口转发隧道，自动切号已拦截', error: '活跃隧道冲突' };
        }
        if (autoSelectMode === 'none') {
          return { ok: false, status: 200, accountId: null, switched: false, reason: '暂无可用健康账号', rejected: [] };
        }
        return { ok: true, status: 200, accountId: ACCT_BETA.id, switched: true, activeAccountEmail: ACCT_BETA.email, dryRun: Boolean(opts.dryRun), reason: 'ok' };
      },
      validateStartRequest: async (req: unknown) => { validatedReqs.push(req); return { ok: true as const }; },
      acquire: async (req: unknown) => {
        acquiredReqs.push(req);
        return { id: 's1', name: 's1', providerId: 'stelaxis.provider-colab', hardware: 'L4' as const, status: 'running' as const };
      },
    } as unknown as ColabDriver;

    const fakeCtx = {
      pluginId: 'stelaxis.provider-colab',
      registerRoute: (def: PluginRouteDefinition) => { routes.set(`${def.method} ${def.path}`, def); },
      events: { emit: (ev: unknown) => { events.push(ev); }, on: () => ({ dispose: () => {} }) },
    } as unknown as PluginContext;

    registerColabRoutes(fakeCtx, fakeDriver);
    return { routes, makeReq, poolCalls, validatedReqs, acquiredReqs, events, setAutoMode: (m: 'ok' | 'conflict' | 'none') => { autoSelectMode = m; }, summary };
  }

  it('preserves all 10 /api/control/* passthrough target routes and serves /pool-summary + /state extensions', async () => {
    const h = setupRouteHarness();
    const requiredTargets = [
      'POST /sessions/start', 'POST /stop', 'POST /extend', 'POST /sessions/set-auto-stop',
      'POST /sessions/cancel-auto-stop', 'POST /forward', 'POST /close-forward',
      'POST /switch-account', 'POST /exec', 'POST /sessions/cancel-provision',
    ];
    for (const key of requiredTargets) expect(h.routes.has(key), `missing ${key}`).toBe(true);

    const poolRes = await h.routes.get('GET /pool-summary')!.handler(h.makeReq('GET', '/pool-summary', { query: { fresh: '1' } }));
    expect(poolRes.body).toMatchObject({
      ready: true, totalBalanceCu: 130, burnRatePerHour: 1.54, activeSessionsCount: 0,
      proxyMode: 'windows_bridge', activeAccountEmail: ACCT_ALPHA.email, activeTunnelsCount: 0,
    });
    expect(h.poolCalls).toEqual([true]);

    const stateRes = await h.routes.get('GET /state')!.handler(h.makeReq('GET', '/state'));
    const stateBody = stateRes.body as Record<string, unknown>;
    expect(stateBody.poolSummary).toEqual(h.summary);
    expect(stateBody.cooldowns).toHaveProperty(ACCT_ALPHA.id);
  });

  it('validates POST /accounts/auto-select (400/409/200) and POST /sessions/start P04 optional fields', async () => {
    const h = setupRouteHarness();
    const auto = h.routes.get('POST /accounts/auto-select')!;
    const start = h.routes.get('POST /sessions/start')!;

    expect((await auto.handler(h.makeReq('POST', '/accounts/auto-select', { body: { tier: 'BAD' } }))).status).toBe(400);
    expect((await auto.handler(h.makeReq('POST', '/accounts/auto-select', { body: { preferredAccountId: '../bad' } }))).status).toBe(400);
    expect((await auto.handler(h.makeReq('POST', '/accounts/auto-select', { body: { dryRun: 'yes' } }))).status).toBe(400);

    h.setAutoMode('conflict');
    const cRes = await auto.handler(h.makeReq('POST', '/accounts/auto-select', { body: {} }));
    expect(cRes.status).toBe(409);
    expect(cRes.body).toMatchObject({ ok: false, switched: false, conflictTunnels: 1 });

    h.setAutoMode('none');
    const nRes = await auto.handler(h.makeReq('POST', '/accounts/auto-select', { body: {} }));
    expect(nRes.status).toBe(200);
    expect(nRes.body).toMatchObject({ ok: false, accountId: null, switched: false });

    h.setAutoMode('ok');
    const okRes = await auto.handler(h.makeReq('POST', '/accounts/auto-select', { body: { tier: 'L4', dryRun: true } }));
    expect(okRes.status).toBe(200);
    expect(okRes.body).toMatchObject({ ok: true, accountId: ACCT_BETA.id, switched: true, dryRun: true });

    expect((await start.handler(h.makeReq('POST', '/sessions/start', { body: { hardware: 'L4', preferredAccountId: '../bad' } }))).status).toBe(400);
    expect((await start.handler(h.makeReq('POST', '/sessions/start', { body: { hardware: 'L4', idempotencyKey: 'bad key;id' } }))).status).toBe(400);
    expect((await start.handler(h.makeReq('POST', '/sessions/start', { body: { hardware: 'L4', autoSwitchAccount: 'true' } }))).status).toBe(400);

    const sOk = await start.handler(
      h.makeReq('POST', '/sessions/start', {
        body: { hardware: 'L4', autoSwitchAccount: true, preferredAccountId: ACCT_BETA.id, idempotencyKey: 'req-p04-1' },
      }),
    );
    expect(sOk.body).toMatchObject({ ok: true, started: true });
    expect(h.validatedReqs[0]).toMatchObject({ hardware: 'L4', autoSwitchAccount: true, preferredAccountId: ACCT_BETA.id, idempotencyKey: 'req-p04-1' });
  });

  it('computes tier min balance and routes via selectAccountForTierFromPool considering cooldowns and remote assignments', () => {
    expect(resolveTierMinBalanceCu('L4', 12, 5, () => null)).toBe(12);
    expect(resolveTierMinBalanceCu('L4', undefined, 5, () => null)).toBe(5);
    expect(resolveTierMinBalanceCu('L4', undefined, null, () => 6)).toBe(1);

    const cd = new AccountCooldownTracker({ now: () => NOW_MS });
    cd.markCooldown(ACCT_BETA.id, '412_limit');
    const res = selectAccountForTierFromPool({
      tier: 'L4',
      savedAccounts: [ACCT_ALPHA, ACCT_BETA, ACCT_GAMMA],
      activeAccountId: ACCT_ALPHA.id,
      defaults: { ...DEFAULT_COLAB_SETTINGS, maxConcurrentSessions: 1, minBalanceCu: 5 },
      managed: [],
      activeTasks: [],
      cooldowns: cd,
      getAccountUsage: (id) =>
        id === ACCT_ALPHA.id ? makeUsage(id, 30) : id === ACCT_BETA.id ? makeUsage(id, 90) : makeUsage(id, 60),
      getRemoteAssignments: (id) =>
        id === ACCT_ALPHA.id ? [{ endpoint: 'ep-unmanaged', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null }] : [],
      getMeasuredRate: () => null,
      options: { nowMs: NOW_MS },
    });
    expect(res.accountId).toBe(ACCT_GAMMA.id);
    expect(res.switched).toBe(true);
  });
});

describe('P04 0022 regressions: ownership, G4 probe safety, 503 autoRetry=false, cross-account replay', () => {
  it('never unassigns or claims concurrent unrelated-g4 or multiple endpoints from before/after diff alone', async () => {
    const scenarios: { label: string; scriptOk: boolean; after: RemoteAssignment[] }[] = [
      {
        label: 'fail-foreign',
        scriptOk: false,
        after: [{ endpoint: 'unrelated-g4', accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null }],
      },
      {
        label: 'ok-foreign-no-proof',
        scriptOk: true,
        after: [{ endpoint: 'unrelated-g4', accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null }],
      },
      {
        label: 'fail-multi',
        scriptOk: false,
        after: [
          { endpoint: 'ep-concurrent-1', accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null },
          { endpoint: 'ep-concurrent-2', accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null },
        ],
      },
      {
        label: 'ok-multi-no-proof',
        scriptOk: true,
        after: [
          { endpoint: 'ep-concurrent-1', accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null },
          { endpoint: 'ep-concurrent-2', accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null },
        ],
      },
    ];

    for (const sc of scenarios) {
      let newCalls = 0;
      const h = createProvisionerHarness({
        prefix: `p04-22-${sc.label}-`,
        assignmentsByRound: (_id, round) => (round === 1 ? [] : sc.after),
        extraDeps: {
          runWslScript: async (_d, script) => {
            if (script.includes('STELAXIS_STATE_EP:')) {
              return { ok: true, exitCode: 0, stdout: '', stderr: '' };
            }
            newCalls += 1;
            return sc.scriptOk
              ? { ok: true, exitCode: 0, stdout: '', stderr: '' }
              : { ok: false, exitCode: 1, stdout: '', stderr: 'failure' };
          },
        },
      });
      await expect(
        h.provisioner.acquire({ hardware: 'G4', autoRetry: false, sessionName: 'mine' }, () => {}),
        sc.label,
      ).rejects.toThrow();
      const unassigns = h.accounts.log.helperCalls.filter((c) => c.op === 'unassign');
      expect(unassigns, `${sc.label} must not unassign`).toEqual([]);
      expect(h.stopped, `${sc.label} must not stop`).toEqual([]);
      expect(h.ledger.listManaged(), `${sc.label} must not claim`).toEqual([]);
      expect(newCalls, `${sc.label} must not reopen`).toBe(1);
    }
  });

  it('never calls onStopSession or unassign for connected G4 when GPU probe times out or aborts', async () => {
    let timeoutCalls = 0;
    const hTimeout = createProvisionerHarness({
      prefix: 'p04-22-g4-timeout-',
      assignmentsByRound: (_id, round) =>
        round === 1 ? [] : [{ endpoint: 'allocated-g4', accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null }],
      execOverrides: {
        runDirectPython: async () => ({ ok: true, exitCode: 0, stdout: 'STELAXIS_GPU_ERR: timeout', stderr: '' }),
      },
      extraDeps: {
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:allocated-g4\n', stderr: '' };
          }
          timeoutCalls += 1;
          return { ok: true, exitCode: 0, stdout: '', stderr: '' };
        },
      },
    });
    hTimeout.ledger.updateDefaults({ minVramMib: 8192, onExhausted: 'stop_and_fail' });
    await expect(
      hTimeout.provisioner.acquire({ hardware: 'G4', autoRetry: false, sessionName: 'mine' }, () => {}),
    ).rejects.toThrow();
    expect(hTimeout.stopped).toEqual([]);
    expect(hTimeout.accounts.log.helperCalls.filter((c) => c.op === 'unassign')).toEqual([]);
    expect(hTimeout.ledger.listManaged()).toEqual([]);
    expect(timeoutCalls).toBe(1);

    const abortCtrl = new AbortController();
    let abortCalls = 0;
    const hAbort = createProvisionerHarness({
      prefix: 'p04-22-g4-abort-',
      assignmentsByRound: (_id, round) =>
        round === 1 ? [] : [{ endpoint: 'allocated-g4', accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null }],
      execOverrides: {
        runDirectPython: async () => {
          abortCtrl.abort();
          return { ok: true, exitCode: 0, stdout: 'STELAXIS_GPU_ERR: timeout', stderr: '' };
        },
      },
      extraDeps: {
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:allocated-g4\n', stderr: '' };
          }
          abortCalls += 1;
          return { ok: true, exitCode: 0, stdout: '', stderr: '' };
        },
      },
    });
    await expect(
      hAbort.provisioner.acquire({ hardware: 'G4', autoRetry: false, sessionName: 'mine' }, () => {}, abortCtrl.signal),
    ).rejects.toThrow();
    expect(hAbort.stopped).toEqual([]);
    expect(hAbort.accounts.log.helperCalls.filter((c) => c.op === 'unassign')).toEqual([]);
    expect(hAbort.ledger.listManaged()).toEqual([]);
    expect(abortCalls).toBe(1);
  });

  it('counts every capacity rejection and never schedules a fourth attempt', async () => {
    vi.useFakeTimers();
    try {
      const starts: number[] = [];
      const h = createProvisionerHarness({
        prefix: 'capacity-budget-',
        assignmentsByRound: () => [],
        extraDeps: {
          runWslScript: async (_d, script) => {
            if (script.includes('STELAXIS_STATE_EP:')) return { ok: true, exitCode: 0, stdout: '', stderr: '' };
            starts.push(Date.now());
            return { ok: false, exitCode: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' };
          },
        },
      });
      const outcome = h.provisioner.acquire({ hardware:'L4', autoRetry:true, maxAttempts:3, retryIntervalSec:5 },
        () => {}).then(() => 'unexpected success', (error:unknown) => String(error));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(starts).toHaveLength(3);
      expect(await outcome).toMatch(/503/);
      const gaps = starts.slice(1).map((time, index) => time - starts[index]!);
      expect(gaps[0]).toBeGreaterThanOrEqual(6_000);
      expect(gaps[0]).toBeLessThanOrEqual(6_500);
      expect(gaps[1]).toBeGreaterThanOrEqual(12_000);
      expect(gaps[1]).toBeLessThanOrEqual(13_000);
      expect(h.provisioner.listPendingAllocations()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('issues exactly 1 allocation call on HTTP 503 when autoRetry is false', async () => {
    vi.useFakeTimers();
    try {
      let newCalls = 0;
      const h = createProvisionerHarness({
        prefix: 'p04-22-503-once-',
        assignmentsByRound: (_id, round) =>
          round === 1 ? [] : [{ endpoint: 'allocated-g4', accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null }],
        extraDeps: {
          runWslScript: async (_d, script) => {
            if (script.includes('STELAXIS_STATE_EP:')) {
              return { ok: true, exitCode: 0, stdout: '', stderr: '' };
            }
            newCalls += 1;
            return {
              ok: false,
              exitCode: 1,
              stdout: '',
              stderr: newCalls === 1 ? 'HTTP 503 Service Unavailable' : 'failure',
            };
          },
        },
      });
      let settled = false;
      const reqPromise = h.provisioner.acquire(
        { hardware: 'G4', autoRetry: false, sessionName: 'mine', retryIntervalSec: 5 },
        () => {},
      );
      const outcome = reqPromise.then(
        () => { settled = true; return 'resolved' as const; },
        (err: unknown) => { settled = true; return err instanceof Error ? err.message : String(err); },
      );
      await vi.advanceTimersByTimeAsync(100);
      if (!settled) {
        await vi.advanceTimersByTimeAsync(7500);
      }
      const result = await outcome;
      expect(result).not.toBe('resolved');
      expect(newCalls).toBe(1);
      expect(h.accounts.log.helperCalls.filter((c) => c.op === 'unassign')).toEqual([]);
      expect(h.stopped).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects cross-account idempotencyKey replay without stitching wrong email or reopening, while preserving same-account replay', async () => {
    let newCalls = 0;
    let switchRef!: { state: { activeAccountId: string | null } };
    const h = createProvisionerHarness({
      prefix: 'p04-22-replay-',
      saved: [ACCT_ALPHA, ACCT_BETA],
      activeAccountId: ACCT_ALPHA.id,
      usages: {
        [ACCT_ALPHA.id]: makeUsage(ACCT_ALPHA.id, 0),
        [ACCT_BETA.id]: makeUsage(ACCT_BETA.id, 100),
      },
      assignmentsByRound: (id, round) =>
        id === ACCT_BETA.id && round >= 2
          ? [{ endpoint: 'beta-cpu', accelerator: 'CPU', variant: 'CPU', shape: 'STD', proxyHost: null }]
          : [],
      extraDeps: {
        switchAccount: async (id) => {
          switchRef.state.activeAccountId = id;
          return id === ACCT_BETA.id ? ACCT_BETA : ACCT_ALPHA;
        },
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:beta-cpu\n', stderr: '' };
          }
          newCalls += 1;
          return { ok: true, exitCode: 0, stdout: '', stderr: '' };
        },
      },
    });
    switchRef = h.accounts;

    const req: ColabAcquireRequest = { hardware: 'CPU', autoSwitchAccount: true, idempotencyKey: 'key1' };
    const initial = await h.provisioner.acquire(req, () => {});
    expect(initial).toMatchObject({
      reused: false,
      accountId: ACCT_BETA.id,
      accountEmail: ACCT_BETA.email,
      endpoint: 'beta-cpu',
    });
    expect(newCalls).toBe(1);

    // Same-account replay on acct-beta MUST still reuse cleanly with exact owner email
    const sameReuse = await h.provisioner.acquire(req, () => {});
    expect(sameReuse).toMatchObject({
      reused: true,
      accountId: ACCT_BETA.id,
      accountEmail: ACCT_BETA.email,
      endpoint: 'beta-cpu',
    });
    expect(newCalls).toBe(1);

    // Cross-account replay after active switches back to acct-alpha MUST reject (no wrong email, no fake reuse, no reopen)
    h.accounts.state.activeAccountId = ACCT_ALPHA.id;
    const preCross = await h.provisioner.validateStartPreconditions(req);
    expect(preCross.ok).toBe(false);
    await expect(h.provisioner.acquire(req, () => {})).rejects.toThrow();
    await expect(
      h.provisioner.acquire({ hardware: 'CPU', autoSwitchAccount: false, idempotencyKey: 'key1' }, () => {}),
    ).rejects.toThrow();
    expect(newCalls).toBe(1);
    expect(h.stopped).toEqual([]);

    // Direct cross-account idempotencyKey replay (no auto-switch on initial call) also rejects & never reopens
    let directCalls = 0;
    const direct = createProvisionerHarness({
      prefix: 'p04-22-direct-replay-',
      saved: [ACCT_ALPHA, ACCT_BETA],
      activeAccountId: ACCT_BETA.id,
      usages: {
        [ACCT_ALPHA.id]: makeUsage(ACCT_ALPHA.id, 100),
        [ACCT_BETA.id]: makeUsage(ACCT_BETA.id, 100),
      },
      assignmentsByRound: (id, round) =>
        id === ACCT_BETA.id && round >= 2
          ? [{ endpoint: 'beta-cpu-direct', accelerator: 'CPU', variant: 'CPU', shape: 'STD', proxyHost: null }]
          : [],
      extraDeps: {
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:beta-cpu-direct\n', stderr: '' };
          }
          directCalls += 1;
          return { ok: true, exitCode: 0, stdout: '', stderr: '' };
        },
      },
    });
    const dReq: ColabAcquireRequest = { hardware: 'CPU', idempotencyKey: 'key-direct' };
    const dInit = await direct.provisioner.acquire(dReq, () => {});
    expect(dInit).toMatchObject({ accountId: ACCT_BETA.id, accountEmail: ACCT_BETA.email, endpoint: 'beta-cpu-direct' });
    direct.accounts.state.activeAccountId = ACCT_ALPHA.id;
    const dPre = await direct.provisioner.validateStartPreconditions(dReq);
    expect(dPre.ok).toBe(false);
    if (!dPre.ok) expect(dPre.status).toBe(409);
    await expect(direct.provisioner.acquire(dReq, () => {})).rejects.toThrow();
    expect(directCalls).toBe(1);
    direct.accounts.state.activeAccountId = ACCT_BETA.id;
    const dReuse = await direct.provisioner.acquire(dReq, () => {});
    expect(dReuse).toMatchObject({ reused: true, accountId: ACCT_BETA.id, accountEmail: ACCT_BETA.email, endpoint: 'beta-cpu-direct' });
    expect(directCalls).toBe(1);
  });

  it('claims only the state-file-proven endpoint when multiple new endpoints appear concurrently', async () => {
    let newCalls = 0;
    const h = createProvisionerHarness({
      prefix: 'p04-22-multi-proven-',
      assignmentsByRound: (_id, round) =>
        round === 1
          ? []
          : [
              { endpoint: 'unrelated-g4', accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null },
              { endpoint: 'my-g4', accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null },
            ],
      extraDeps: {
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:my-g4\n', stderr: '' };
          }
          newCalls += 1;
          return { ok: true, exitCode: 0, stdout: '', stderr: '' };
        },
      },
    });
    const sess = await h.provisioner.acquire({ hardware: 'G4', autoRetry: false, sessionName: 'mine' }, () => {});
    expect(sess.endpoint).toBe('my-g4');
    expect(newCalls).toBe(1);
    expect(h.accounts.log.helperCalls.filter((c) => c.op === 'unassign')).toEqual([]);
    expect(h.stopped).toEqual([]);
    expect(h.ledger.listManaged().map((m) => m.endpoint)).toEqual(['my-g4']);
  });
});

describe('P04 0023 regressions: unknown/probe suspension & persistence, control/503, G4 provider release guard', () => {
  function readPersistedJsonBlob(dir: string): string {
    if (!fs.existsSync(dir)) return '';
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
      .join('\n');
  }

  function createMinimalAllocationHarness(mode: '503' | 'control' | 'probe' | 'unknown') {
    let rounds = 0;
    let calls = 0;
    const stopped: string[] = [];
    const released: string[][] = [];
    const live: { endpoint: string; accelerator: string; variant: string; shape: string; proxy_host: string | null }[] = [];
    const events: string[] = [];
    const rows: ManagedSessionRecord[] = [];
    const minimalLedger = {
      listManaged: () => rows,
      upsertManaged: (r: ManagedSessionRecord) => {
        const idx = rows.findIndex((x) => x.accountId === r.accountId && ((r.endpoint && x.endpoint === r.endpoint) || x.name === r.name));
        if (idx >= 0) rows[idx] = r;
        else rows.push(r);
      },
      getManaged: (ep: string, id?: string) => rows.find((r) => (r.endpoint === ep || r.name === ep) && (!id || r.accountId === id)) ?? null,
      getDefaults: () => ({
        ...DEFAULT_COLAB_SETTINGS,
        minBalanceCu: 1,
        maxConcurrentSessions: 2,
        minVramMib: 8192,
        maxWaitSec: 120,
        retryDelaySec: 5,
        onExhausted: 'stop_and_fail' as const,
        idleTimeoutSec: null,
        maxRuntimeSec: null,
      }),
    };
    const deps: ProvisionerDeps = {
      providerId: 'stelaxis.provider-colab',
      pluginRootDir: 'C:\\fake-plugin',
      keepalive: new WslHostKeepalive(),
      accounts: {
        listSaved: () => [ACCT_ALPHA],
        getActiveAccountId: () => ACCT_ALPHA.id,
        slotLock: new SlotLock(),
        callHelper: async (op: string, args: string[] = []) => {
          if (op === 'unassign') {
            released.push([...args]);
            return { ok: true, data: {} };
          }
          rounds += 1;
          if (rounds === 2 && mode === 'unknown') return { ok: false, error: 'offline' };
          return { ok: true, data: { accounts: [{ id: ACCT_ALPHA.id, ok: true, assignments: [...live] }] } };
        },
      } as unknown as AccountStore,
      ledger: minimalLedger as unknown as ColabLedgerStore,
      getRemoteAssignments: () =>
        live.map((a) => ({ endpoint: a.endpoint, accelerator: a.accelerator, variant: a.variant, shape: a.shape, proxyHost: a.proxy_host })),
      getAccountUsage: () => makeUsage(ACCT_ALPHA.id, 100),
      onChange: () => {},
      getDistro: () => 'Ubuntu-Test',
      getColabPath: () => '/usr/local/bin/colab',
      getPythonPath: () => '/usr/bin/python3',
      runPatchScript: async () => ({ ok: true, degraded: false, summary: 'patched' }),
      orphanReapGraceMs: 0,
      runWslScript: async (_d, script) => {
        if (script.includes('STELAXIS_STATE_EP:')) {
          return { ok: true, exitCode: 0, stdout: calls > 0 ? `STELAXIS_STATE_EP:g4-${calls}\n` : '', stderr: '' };
        }
        calls += 1;
        if (mode === '503') return { ok: false, exitCode: 1, stdout: '', stderr: 'HTTP 503' };
        live.push({ endpoint: `g4-${calls}`, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxy_host: null });
        return mode === 'unknown'
          ? { ok: false, exitCode: 1, stdout: '', stderr: 'timeout' }
          : { ok: true, exitCode: 0, stdout: '', stderr: '' };
      },
      execRunner: {
        runDirectPython: async () => ({
          ok: true,
          exitCode: 0,
          stdout: mode === 'probe' ? 'STELAXIS_GPU_ERR: timeout' : 'STELAXIS_GPU:RTX PRO, 96000',
          stderr: '',
        }),
        deployWatchdog: async () => true,
      } as unknown as ColabExecRunner,
      onStopSession: async (target) => {
        stopped.push(target.endpoint ?? target.name);
      },
    };
    const provisioner = new ColabProvisioner(deps);
    return {
      provisioner,
      getCalls: () => calls,
      getRounds: () => rounds,
      live,
      released,
      stopped,
      events,
      rows,
    };
  }

  it('suspends unknown allocation (timeout + query failure) at calls===1 with persisted identity and blocks same-key resubmit & restart without blocking unrelated keys', async () => {
    // 1) Minimal mock ledger matching checks-0023/P04/allocation.cjs
    const min = createMinimalAllocationHarness('unknown');
    const minReq: ColabAcquireRequest = {
      hardware: 'G4',
      idempotencyKey: 'same',
      autoRetry: true,
      maxAttempts: 2,
      sessionName: 'mine',
    };
    await expect(min.provisioner.acquire(minReq, (e) => min.events.push(e.stage))).rejects.toThrow();
    expect(min.getCalls()).toBe(1);
    expect(min.live).toHaveLength(1);
    expect(min.released).toEqual([]);
    expect(min.stopped).toEqual([]);
    expect(min.events).not.toContain('retrying');

    // Same-key resubmission before reconciliation must remain suspended
    await expect(min.provisioner.acquire(minReq, (e) => min.events.push(e.stage))).rejects.toThrow();
    expect(min.getCalls()).toBe(1);
    expect(min.live).toHaveLength(1);
    expect(min.released).toEqual([]);
    expect(min.stopped).toEqual([]);

    // 2) Real ColabLedgerStore persistence across restart
    const dir = makeTempDir('p04-23-unknown-');
    let calls = 0;
    let queryRound = 0;
    const live: RemoteAssignment[] = [];
    const unassigns: string[][] = [];
    const stopped: string[] = [];

    const makeProvisioner = (ledger: ColabLedgerStore) =>
      new ColabProvisioner({
        providerId: 'stelaxis.provider-colab',
        pluginRootDir: 'C:\\fake-plugin',
        getDistro: () => 'Ubuntu-Test',
        getColabPath: () => '/usr/local/bin/colab',
        getPythonPath: () => '/usr/bin/python3',
        keepalive: new WslHostKeepalive(),
        accounts: createFakeAccounts({
          saved: [ACCT_ALPHA],
          activeAccountId: ACCT_ALPHA.id,
          callHelperImpl: async (op, args = []) => {
            if (op === 'unassign') {
              unassigns.push([...args]);
              return { ok: true, data: {} };
            }
            if (op === 'assignments') {
              queryRound += 1;
              if (queryRound === 2) return { ok: false, error: 'offline' };
              return {
                ok: true,
                data: {
                  accounts: [{
                    id: ACCT_ALPHA.id,
                    ok: true,
                    assignments: live.map((a) => ({
                      endpoint: a.endpoint,
                      accelerator: a.accelerator,
                      variant: a.variant,
                      shape: a.shape,
                      proxy_host: a.proxyHost,
                    })),
                  }],
                },
              };
            }
            return { ok: true, data: {} };
          },
        }).store,
        ledger,
        execRunner: createFakeExec({
          runDirectPython: async () => ({ ok: true, exitCode: 0, stdout: 'STELAXIS_GPU:NVIDIA L4, 23034', stderr: '' }),
        }).execRunner,
        getAccountUsage: () => makeUsage(ACCT_ALPHA.id, 100),
        getRemoteAssignments: () => [...live],
        orphanReapGraceMs: 0,
        onStopSession: async (t) => { stopped.push(t.endpoint ?? t.name); },
        onChange: () => {},
        runPatchScript: async () => ({ ok: true, degraded: false, summary: 'patched' }),
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            if (script.includes("'other-l4'")) return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:l4-other\n', stderr: '' };
            return { ok: true, exitCode: 0, stdout: '', stderr: '' };
          }
          calls += 1;
          if (script.includes("'other-l4'")) {
            live.push({ endpoint: 'l4-other', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null });
            return { ok: true, exitCode: 0, stdout: 'created', stderr: '' };
          }
          live.push({ endpoint: `g4-unk-${calls}`, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
          return { ok: false, exitCode: 1, stdout: '', stderr: 'timeout' };
        },
      });

    const ledger1 = new ColabLedgerStore(dir);
    ledger1.updateDefaults({ maxConcurrentSessions: 3, minBalanceCu: 1 });
    const p1 = makeProvisioner(ledger1);
    const unkReq: ColabAcquireRequest = {
      hardware: 'G4',
      idempotencyKey: 'unk-key-1',
      autoRetry: true,
      maxAttempts: 2,
      sessionName: 'unk-g4',
    };
    await expect(p1.acquire(unkReq, () => {})).rejects.toThrow();
    expect(calls).toBe(1);
    expect(unassigns).toEqual([]);
    expect(stopped).toEqual([]);

    const persistedText = readPersistedJsonBlob(dir);
    expect(persistedText).toContain(ACCT_ALPHA.id);
    expect(persistedText).toContain('unk-key-1');

    // Same-key resubmit before restart
    await expect(p1.acquire(unkReq, () => {})).rejects.toThrow();
    expect(calls).toBe(1);

    // Simulated restart: reopen ledger from disk + brand-new ColabProvisioner
    const ledger2 = new ColabLedgerStore(dir);
    const p2 = makeProvisioner(ledger2);
    const preAfterRestart = await p2.validateStartPreconditions(unkReq);
    expect(preAfterRestart.ok).toBe(false);
    await expect(p2.acquire(unkReq, () => {})).rejects.toThrow();
    expect(calls).toBe(1);
    expect(unassigns).toEqual([]);
    expect(stopped).toEqual([]);

    // Unrelated idempotencyKey MUST still work normally after restart
    const other = await p2.acquire(
      { hardware: 'L4', idempotencyKey: 'other-key-2', autoRetry: false, sessionName: 'other-l4' },
      () => {},
    );
    expect(other.endpoint).toBe('l4-other');
    expect(calls).toBe(2);
    expect(unassigns).toEqual([]);
    expect(stopped).toEqual([]);
  }, 25_000);

  it('remembers allocated G4 endpoint on GPU probe timeout and blocks second G4 on same-key resubmit and across restart', async () => {
    // 1) Minimal mock ledger matching checks-0023/P04/allocation.cjs
    const min = createMinimalAllocationHarness('probe');
    const minReq: ColabAcquireRequest = {
      hardware: 'G4',
      idempotencyKey: 'same',
      autoRetry: false,
      maxAttempts: 2,
      sessionName: 'mine',
    };
    await expect(min.provisioner.acquire(minReq, (e) => min.events.push(e.stage))).rejects.toThrow();
    await expect(min.provisioner.acquire(minReq, (e) => min.events.push(e.stage))).rejects.toThrow();
    expect(min.getCalls()).toBe(1);
    expect(min.live).toHaveLength(1);
    expect(min.live[0]?.endpoint).toBe('g4-1');
    expect(min.released).toEqual([]);
    expect(min.stopped).toEqual([]);
    expect(min.rows.some((r) => r.endpoint === 'g4-1' && r.accountId === ACCT_ALPHA.id)).toBe(true);

    // 2) Real ColabLedgerStore persistence across restart
    const dir = makeTempDir('p04-23-probe-');
    let calls = 0;
    const live: RemoteAssignment[] = [];
    const unassigns: string[][] = [];
    const stopped: string[] = [];

    const makeProvisioner = (ledger: ColabLedgerStore) =>
      new ColabProvisioner({
        providerId: 'stelaxis.provider-colab',
        pluginRootDir: 'C:\\fake-plugin',
        getDistro: () => 'Ubuntu-Test',
        getColabPath: () => '/usr/local/bin/colab',
        getPythonPath: () => '/usr/bin/python3',
        keepalive: new WslHostKeepalive(),
        accounts: createFakeAccounts({
          saved: [ACCT_ALPHA],
          activeAccountId: ACCT_ALPHA.id,
          callHelperImpl: async (op, args = []) => {
            if (op === 'unassign') {
              unassigns.push([...args]);
              return { ok: true, data: {} };
            }
            if (op === 'assignments') {
              return {
                ok: true,
                data: {
                  accounts: [{
                    id: ACCT_ALPHA.id,
                    ok: true,
                    assignments: live.map((a) => ({
                      endpoint: a.endpoint,
                      accelerator: a.accelerator,
                      variant: a.variant,
                      shape: a.shape,
                      proxy_host: a.proxyHost,
                    })),
                  }],
                },
              };
            }
            return { ok: true, data: {} };
          },
        }).store,
        ledger,
        execRunner: createFakeExec({
          runDirectPython: async () => ({
            ok: true,
            exitCode: 0,
            stdout: live.some((a) => a.endpoint === 'l4-clean') ? 'STELAXIS_GPU:NVIDIA L4, 23034' : 'STELAXIS_GPU_ERR: timeout',
            stderr: '',
          }),
        }).execRunner,
        getAccountUsage: () => makeUsage(ACCT_ALPHA.id, 100),
        getRemoteAssignments: () => [...live],
        orphanReapGraceMs: 0,
        onStopSession: async (t) => { stopped.push(t.endpoint ?? t.name); },
        onChange: () => {},
        runPatchScript: async () => ({ ok: true, degraded: false, summary: 'patched' }),
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            if (script.includes("'other-l4'")) return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:l4-clean\n', stderr: '' };
            return { ok: true, exitCode: 0, stdout: `STELAXIS_STATE_EP:g4-${calls}\n`, stderr: '' };
          }
          calls += 1;
          if (script.includes("'other-l4'")) {
            live.push({ endpoint: 'l4-clean', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null });
            return { ok: true, exitCode: 0, stdout: 'created', stderr: '' };
          }
          live.push({ endpoint: `g4-${calls}`, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
          return { ok: true, exitCode: 0, stdout: 'created', stderr: '' };
        },
      });

    const ledger1 = new ColabLedgerStore(dir);
    ledger1.updateDefaults({ maxConcurrentSessions: 3, minBalanceCu: 1, minVramMib: 8192, onExhausted: 'stop_and_fail' });
    const p1 = makeProvisioner(ledger1);
    const probeReq: ColabAcquireRequest = {
      hardware: 'G4',
      idempotencyKey: 'probe-key-1',
      autoRetry: false,
      maxAttempts: 2,
      sessionName: 'mine',
    };
    await expect(p1.acquire(probeReq, () => {})).rejects.toThrow();
    expect(calls).toBe(1);
    expect(unassigns).toEqual([]);
    expect(stopped).toEqual([]);

    const persistedText = readPersistedJsonBlob(dir);
    expect(persistedText).toContain(ACCT_ALPHA.id);
    expect(persistedText).toContain('probe-key-1');
    expect(persistedText).toContain('g4-1');

    // Same-key resubmit before restart
    await expect(p1.acquire(probeReq, () => {})).rejects.toThrow();
    expect(calls).toBe(1);

    // Simulated restart: reopened ledger persists g4-1 pending state (without leaking into ready managed list) and blocks opening a second G4
    const ledger2 = new ColabLedgerStore(dir);
    expect(ledger2.listManaged()).toEqual([]);
    const p2 = makeProvisioner(ledger2);
    const preRestart = await p2.validateStartPreconditions(probeReq);
    expect(preRestart.ok).toBe(false);
    await expect(p2.acquire(probeReq, () => {})).rejects.toThrow();
    await expect(p2.acquire({ hardware: 'G4', autoRetry: false, sessionName: 'mine' }, () => {})).rejects.toThrow();
    expect(calls).toBe(1);
    expect(live).toHaveLength(1);
    expect(unassigns).toEqual([]);
    expect(stopped).toEqual([]);

    // Unrelated key on L4 still works cleanly
    const l4 = await p2.acquire(
      { hardware: 'L4', idempotencyKey: 'probe-other-l4', autoRetry: false, sessionName: 'other-l4' },
      () => {},
    );
    expect(l4.endpoint).toBe('l4-clean');
    expect(calls).toBe(2);
    expect(unassigns).toEqual([]);
    expect(stopped).toEqual([]);
  });

  it('preserves control G4 same-card reuse ([["g4-1", false], ["g4-1", true]]) and single-attempt 503 with autoRetry:false', async () => {
    const ctrl = createMinimalAllocationHarness('control');
    const ctrlReq: ColabAcquireRequest = {
      hardware: 'G4',
      idempotencyKey: 'same',
      autoRetry: false,
      maxAttempts: 2,
      sessionName: 'mine',
    };
    const r1 = await ctrl.provisioner.acquire(ctrlReq, (e) => ctrl.events.push(e.stage));
    const r2 = await ctrl.provisioner.acquire(ctrlReq, (e) => ctrl.events.push(e.stage));
    expect([
      [r1.endpoint, Boolean(r1.reused)],
      [r2.endpoint, Boolean(r2.reused)],
    ]).toEqual([
      ['g4-1', false],
      ['g4-1', true],
    ]);
    expect(ctrl.getCalls()).toBe(1);
    expect(ctrl.live).toHaveLength(1);
    expect(ctrl.released).toEqual([]);
    expect(ctrl.stopped).toEqual([]);

    const h503 = createMinimalAllocationHarness('503');
    await expect(
      h503.provisioner.acquire(
        { hardware: 'G4', idempotencyKey: 'same', autoRetry: false, maxAttempts: 2, sessionName: 'mine' },
        (e) => h503.events.push(e.stage),
      ),
    ).rejects.toThrow(/503/);
    expect(h503.getCalls()).toBe(1);
    expect(h503.live).toHaveLength(0);
    expect(h503.released).toEqual([]);
    expect(h503.stopped).toEqual([]);
  });

  it('keeps 412 cooldown, balance protection, cancel handling, and other-device concurrent endpoint isolation intact', async () => {
    // 1) 412 records cooldown without turning the request into a pending claim
    const cd = new AccountCooldownTracker({ now: () => Date.now() });
    let swRef!: { state: { activeAccountId: string | null } };
    let swCalls = 0;
    const h412 = createProvisionerHarness({
      prefix: 'p04-23-412-',
      saved: [ACCT_ALPHA, ACCT_BETA],
      usages: { [ACCT_ALPHA.id]: makeUsage(ACCT_ALPHA.id, 50), [ACCT_BETA.id]: makeUsage(ACCT_BETA.id, 80) },
      assignmentsByRound: (id, round) =>
        id === ACCT_BETA.id && round >= 2
          ? [{ endpoint: 'beta-l4-412', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null }]
          : [],
      extraDeps: {
        cooldowns: cd,
        listActiveTunnels: () => [],
        switchAccount: async (id) => {
          swRef.state.activeAccountId = id;
          return ACCT_BETA;
        },
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            return { ok: true, exitCode: 0, stdout: swCalls >= 2 ? 'STELAXIS_STATE_EP:beta-l4-412\n' : '', stderr: '' };
          }
          swCalls += 1;
          if (swCalls === 1) return { ok: false, exitCode: 1, stdout: '', stderr: 'TooManyAssignmentsError' };
          return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' };
        },
      },
    });
    swRef = h412.accounts;
    const s412Res = await h412.provisioner.acquire(
      { hardware: 'L4', idempotencyKey: 'k-412', autoSwitchAccount: true, autoRetry: false }, () => {},
    );
    expect(s412Res.accountId).toBe(ACCT_BETA.id);
    expect(s412Res.endpoint).toBe('beta-l4-412');
    expect(swRef.state.activeAccountId).toBe(ACCT_BETA.id);
    expect(swCalls).toBe(2);
    expect(cd.getCooldown(ACCT_ALPHA.id, Date.now(), 'L4')?.kind).toBe('412_limit');
    expect(h412.provisioner.listPendingAllocations()).toEqual([]);

    // 2) Balance protection blocks G4 before any allocation call
    const bal = createProvisionerHarness({
      prefix: 'p04-23-bal-',
      usages: { [ACCT_ALPHA.id]: makeUsage(ACCT_ALPHA.id, 4.5) },
    });
    bal.ledger.updateDefaults({ minBalanceCu: 5 });
    await expect(bal.provisioner.acquire({ hardware: 'G4', idempotencyKey: 'k-bal', autoRetry: false }, () => {})).rejects.toThrow(/不足或触及保底下限/);
    expect(bal.wslLog).toHaveLength(0);

    // 3) Pre-alloc cancel does not call runWslScript and does not block subsequent clean retry
    const cancelCtrl = new AbortController();
    cancelCtrl.abort();
    let cancelCalls = 0;
    const hCancel = createProvisionerHarness({
      prefix: 'p04-23-cancel-',
      assignmentsByRound: (_id, round) =>
        round >= 2 ? [{ endpoint: 'l4-after-cancel', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null }] : [],
      extraDeps: {
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:l4-after-cancel\n', stderr: '' };
          cancelCalls += 1;
          return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' };
        },
      },
    });
    await expect(hCancel.provisioner.acquire({ hardware: 'L4', idempotencyKey: 'k-cancel' }, () => {}, cancelCtrl.signal)).rejects.toThrow(/开卡已取消/);
    expect(cancelCalls).toBe(0);
    const afterCancel = await hCancel.provisioner.acquire({ hardware: 'L4', idempotencyKey: 'k-cancel', autoRetry: false }, () => {});
    expect(afterCancel.endpoint).toBe('l4-after-cancel');
    expect(cancelCalls).toBe(1);

    // 4) Other-device concurrent G4 endpoint with no state proof: zero release, zero claim, same-key suspended
    let concCalls = 0;
    const hConc = createProvisionerHarness({
      prefix: 'p04-23-conc-',
      assignmentsByRound: (_id, round) =>
        round === 1 ? [] : [{ endpoint: 'other-device-g4', accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null }],
      extraDeps: {
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) return { ok: true, exitCode: 0, stdout: '', stderr: '' };
          concCalls += 1;
          return { ok: false, exitCode: 1, stdout: '', stderr: 'timeout' };
        },
      },
    });
    const concReq: ColabAcquireRequest = {
      hardware: 'G4',
      idempotencyKey: 'k-conc',
      autoRetry: true,
      maxAttempts: 2,
      retryIntervalSec: 5,
      sessionName: 'mine',
    };
    await expect(hConc.provisioner.acquire(concReq, () => {})).rejects.toThrow();
    await expect(hConc.provisioner.acquire(concReq, () => {})).rejects.toThrow();
    expect(concCalls).toBe(1);
    expect(hConc.accounts.log.helperCalls.filter((c) => c.op === 'unassign')).toEqual([]);
    expect(hConc.stopped).toEqual([]);
    expect(hConc.ledger.getManaged('other-device-g4', ACCT_ALPHA.id)).toBeNull();
  }, 20_000);

  it('protects G4 on both release and manual POST /stop, while ordinary L4 release still works', async () => {
    const dir = makeTempDir('p04-23-release-guard-');
    const seedLedger = new ColabLedgerStore(dir);
    seedLedger.upsertManaged(makeManaged({ name: 'g4-train', accountId: ACCT_ALPHA.id, endpoint: 'ep-g4-train', hardware: 'G4', gpuName: 'RTX PRO 6000' }));
    seedLedger.upsertManaged(makeManaged({ name: 'l4-train', accountId: ACCT_ALPHA.id, endpoint: 'ep-l4-train', hardware: 'L4', gpuName: 'NVIDIA L4' }));
    seedLedger.upsertPendingAllocation({
      id: 'pend-g4-1',
      accountId: ACCT_ALPHA.id,
      idempotencyKey: 'pend-key-1',
      sessionName: 'pending-g4-mine',
      hardware: 'G4',
      endpoint: null,
      endpointStatus: 'unknown',
      status: 'pending_verification',
      reason: 'unknown_outcome',
      detail: 'timeout without remote list',
      createdAtMs: NOW_MS,
      updatedAtMs: NOW_MS,
    });

    const startSpy = vi.spyOn(UsageTracker.prototype, 'start').mockImplementation(() => {});
    // Activating with a pending record reconciles immediately. Never start the host CLI in this fixture.
    const helper = vi.spyOn(AccountStore.prototype, 'callHelper').mockResolvedValue({
      ok: false, error: { kind: 'not_installed', detail: 'offline test' },
    });
    const overview = vi.spyOn(WslColabDriver.prototype, 'getOverview');
    const unlock = vi.fn();
    const lock = vi.fn(() => ({ dispose: unlock }));
    const stopCalls: { target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>; reason?: string }[] = [];
    const stopSpy = vi.spyOn(WslColabDriver.prototype, 'stopSession').mockImplementation(async (target, reason) => {
      stopCalls.push({ target, reason });
    });

    const routes = new Map<string, PluginRouteDefinition>();
    const emitted: unknown[] = [];
    const subscriptions: { dispose: () => void | Promise<void> }[] = [];
    let registeredProvider: ComputeProvider | null = null;

    const fakeCtx = {
      pluginId: 'stelaxis.provider-colab',
      rootDir: 'C:\\fake-plugin',
      dataDir: dir,
      settings: { get: <T>(_key: string, fallback: T): T => fallback },
      runs: { getSessionReleaseHold: () => undefined, getSessionLockOwner: () => null, acquireSessionLock: lock },
      subscriptions,
      events: {
        emit: (ev: unknown) => { emitted.push(ev); },
        on: () => ({ dispose: () => {} }),
      },
      registry: {
        registerComputeProvider: (p: ComputeProvider) => { registeredProvider = p; },
      },
      registerRoute: (def: PluginRouteDefinition) => { routes.set(`${def.method} ${def.path}`, def); },
    } as unknown as PluginContext;

    try {
      colabServerPlugin.activate(fakeCtx);
      expect(registeredProvider).not.toBeNull();
      const provider = registeredProvider!;

      // 1) Automatic provider.release() on explicit G4 session MUST NOT call stopSession
      const g4Session: ComputeSession = {
        id: 'g4-train',
        name: 'g4-train',
        providerId: 'stelaxis.provider-colab',
        accountId: ACCT_ALPHA.id,
        endpoint: 'ep-g4-train',
        hardware: 'G4',
        gpuName: 'RTX PRO 6000',
        status: 'running',
      };
      let g4Err: Error | null = null;
      try {
        await provider.release(g4Session);
      } catch (err) {
        g4Err = err instanceof Error ? err : new Error(String(err));
      }
      expect(stopCalls).toHaveLength(0);
      const hasG4ProtectionNotice =
        Boolean(g4Err && /G4|保护|停卡|释放/i.test(g4Err.message)) ||
        emitted.some((ev) => /G4|保护|停卡|释放/i.test(JSON.stringify(ev)));
      expect(hasG4ProtectionNotice).toBe(true);

      // 2) Case-insensitive hardware/gpuName G4 variants (including RTX PRO 6000), stale-endpoint managed fallback, and omitted-accountId pending G4 MUST ALSO be protected
      const extraProtectedSessions: ComputeSession[] = [
        {
          id: 'g4-train',
          name: 'g4-train',
          providerId: 'stelaxis.provider-colab',
          accountId: ACCT_ALPHA.id,
          endpoint: 'ep-g4-train',
          hardware: 'GPU',
          gpuName: 'NVIDIA RTX PRO 6000 G4',
          status: 'running',
        },
        {
          id: 'unmanaged-rtx',
          name: 'unmanaged-rtx',
          providerId: 'stelaxis.provider-colab',
          hardware: 'GPU',
          gpuName: 'NVIDIA RTX PRO 6000',
          status: 'running',
        },
        {
          id: 'g4-train',
          name: 'g4-train',
          providerId: 'stelaxis.provider-colab',
          accountId: ACCT_ALPHA.id,
          endpoint: 'ep-stale-mismatch',
          hardware: 'GPU',
          status: 'running',
        },
        {
          id: 'pending-g4-mine',
          name: 'pending-g4-mine',
          providerId: 'stelaxis.provider-colab',
          hardware: 'GPU',
          status: 'running',
        },
      ];
      for (const protectedSess of extraProtectedSessions) {
        await expect(provider.release(protectedSess)).rejects.toThrow(/G4|待核清|保护|停卡|释放/i);
      }
      expect(stopCalls).toHaveLength(0);

      // 3) Normal non-G4 (L4) automatic release MUST remain intact for cost protection
      const l4Session: ComputeSession = {
        id: 'l4-train',
        name: 'l4-train',
        providerId: 'stelaxis.provider-colab',
        accountId: ACCT_ALPHA.id,
        endpoint: 'ep-l4-train',
        hardware: 'L4',
        gpuName: 'NVIDIA L4',
        status: 'running',
      };
      await provider.release(l4Session);
      expect(stopCalls).toHaveLength(1);
      expect(stopCalls[0]?.target.endpoint).toBe('ep-l4-train');

      // 4) Require a fresh overview and exercise the real host-lock path for both targets.
      overview.mockResolvedValue({
        providerId: 'stelaxis.provider-colab', activeAccountId: ACCT_ALPHA.id, connected: true, canMutate: true,
        accounts: [], forwards: [], sessionsFresh: true, sessions: [g4Session, l4Session],
      });
      const stopRoute = routes.get('POST /stop');
      expect(stopRoute).toBeDefined();
      const requestStop = (session: ComputeSession) => stopRoute!.handler({
        method: 'POST',
        path: '/stop',
        params: {},
        query: {},
        headers: {},
        body: { sessionName: session.name, endpoint: session.endpoint, accountId: ACCT_ALPHA.id },
        signal: new AbortController().signal,
      });
      expect((await requestStop(g4Session)).status).toBe(409);
      expect(stopCalls).toHaveLength(1);
      expect(lock).not.toHaveBeenCalled();
      const manualRes = await requestStop(l4Session);
      expect(manualRes.status ?? 200).toBe(200);
      expect(manualRes.body).toEqual({ ok: true });
      expect(stopCalls).toHaveLength(2);
      expect(stopCalls[1]).toMatchObject({
        target: { name: 'l4-train', endpoint: 'ep-l4-train', accountId: ACCT_ALPHA.id },
        reason: 'user',
      });
      expect(lock).toHaveBeenCalledTimes(1);
      expect(unlock).toHaveBeenCalledTimes(1);
      expect(overview).toHaveBeenCalledTimes(2);
      expect(helper).toHaveBeenCalledWith('assignments', [ACCT_ALPHA.id], undefined, 25_000);
    } finally {
      for (const sub of subscriptions) {
        await Promise.resolve(sub.dispose());
      }
      stopSpy.mockRestore();
      overview.mockRestore();
      helper.mockRestore();
      startSpy.mockRestore();
    }
  });
});

describe('P04 0024 regressions: delayed empty-list unknown outcome, refresh reconciliation & definite-rejection boundary', () => {
  function readPersistedJsonBlob(dir: string): string {
    if (!fs.existsSync(dir)) return '';
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
      .join('\n');
  }

  function createDelayProbeHarness(mode: 'delay' | 'visibleImmediately', hardware: 'G4' | 'L4' = 'G4') {
    let rounds = 0;
    let calls = 0;
    const stopped: string[] = [];
    const released: string[][] = [];
    const live: { endpoint: string; accelerator: string; variant: string; shape: string; proxy_host: string | null }[] = [];
    const events: string[] = [];
    const rows: ManagedSessionRecord[] = [];
    const minimalLedger = {
      listManaged: () => rows,
      upsertManaged: (r: ManagedSessionRecord) => {
        const idx = rows.findIndex((x) => x.accountId === r.accountId && ((r.endpoint && x.endpoint === r.endpoint) || x.name === r.name));
        if (idx >= 0) rows[idx] = r;
        else rows.push(r);
      },
      getManaged: (ep: string, id?: string) => rows.find((r) => (r.endpoint === ep || r.name === ep) && (!id || r.accountId === id)) ?? null,
      getDefaults: () => ({
        ...DEFAULT_COLAB_SETTINGS,
        minBalanceCu: 1,
        maxConcurrentSessions: 2,
        minVramMib: 8192,
        maxWaitSec: 120,
        retryDelaySec: 5,
        onExhausted: 'stop_and_fail' as const,
        idleTimeoutSec: null,
        maxRuntimeSec: null,
      }),
    };
    const deps: ProvisionerDeps = {
      providerId: 'stelaxis.provider-colab',
      pluginRootDir: 'C:\\fake-plugin',
      keepalive: new WslHostKeepalive(),
      accounts: {
        listSaved: () => [ACCT_ALPHA],
        getActiveAccountId: () => ACCT_ALPHA.id,
        slotLock: new SlotLock(),
        callHelper: async (op: string, args: string[] = []) => {
          if (op === 'unassign') {
            released.push([...args]);
            return { ok: true, data: {} };
          }
          rounds += 1;
          if (rounds === 2 && mode === 'delay') {
            return { ok: true, data: { accounts: [{ id: ACCT_ALPHA.id, ok: true, assignments: [] }] } };
          }
          return { ok: true, data: { accounts: [{ id: ACCT_ALPHA.id, ok: true, assignments: [...live] }] } };
        },
      } as unknown as AccountStore,
      ledger: minimalLedger as unknown as ColabLedgerStore,
      getRemoteAssignments: () =>
        live.map((a) => ({ endpoint: a.endpoint, accelerator: a.accelerator, variant: a.variant, shape: a.shape, proxyHost: a.proxy_host })),
      getAccountUsage: () => makeUsage(ACCT_ALPHA.id, 100),
      onChange: () => {},
      getDistro: () => 'Ubuntu-Test',
      getColabPath: () => '/usr/local/bin/colab',
      getPythonPath: () => '/usr/bin/python3',
      runPatchScript: async () => ({ ok: true, degraded: false, summary: 'patched' }),
      orphanReapGraceMs: 0,
      runWslScript: async (_d, script) => {
        if (script.includes('STELAXIS_STATE_EP:')) {
          return { ok: true, exitCode: 0, stdout: '', stderr: '' };
        }
        calls += 1;
        live.push({
          endpoint: `${hardware.toLowerCase()}-${calls}`,
          accelerator: hardware,
          variant: 'GPU',
          shape: 'STD',
          proxy_host: null,
        });
        return { ok: false, exitCode: 1, stdout: '', stderr: 'timeout' };
      },
      execRunner: {
        runDirectPython: async () => ({ ok: true, exitCode: 0, stdout: 'STELAXIS_GPU:RTX PRO, 96000', stderr: '' }),
        deployWatchdog: async () => true,
      } as unknown as ColabExecRunner,
      onStopSession: async (target) => {
        stopped.push(target.endpoint ?? target.name);
      },
    };
    return {
      provisioner: new ColabProvisioner(deps),
      getCalls: () => calls,
      getRounds: () => rounds,
      live,
      released,
      stopped,
      events,
    };
  }

  it('suspends timeout + temporarily empty assignment list (delay) and visibleImmediately at calls===1, active===1 with zero release/stop and no retrying', async () => {
    for (const mode of ['delay', 'visibleImmediately'] as const) {
      const h = createDelayProbeHarness(mode, 'G4');
      const req: ColabAcquireRequest = {
        hardware: 'G4',
        idempotencyKey: 'same',
        autoRetry: true,
        maxAttempts: 2,
        sessionName: 'mine',
      };
      await expect(h.provisioner.acquire(req, (e) => h.events.push(e.stage)), mode).rejects.toThrow();
      expect(h.getCalls(), `${mode} calls`).toBe(1);
      expect(h.live, `${mode} active`).toHaveLength(1);
      expect(h.live[0]?.endpoint).toBe('g4-1');
      expect(h.released, `${mode} released`).toEqual([]);
      expect(h.stopped, `${mode} stopped`).toEqual([]);
      expect(h.events, `${mode} events`).not.toContain('retrying');
      expect(
        h.provisioner.listPendingAllocations().some(
          (p) => p.accountId === ACCT_ALPHA.id && p.idempotencyKey === 'same' && p.sessionName === 'mine',
        ),
        `${mode} pending record`,
      ).toBe(true);

      // Same-key resubmission before reconciliation MUST remain blocked without reopening or releasing
      await expect(h.provisioner.acquire(req, (e) => h.events.push(e.stage)), `${mode} resubmit`).rejects.toThrow();
      expect(h.getCalls(), `${mode} resubmit calls`).toBe(1);
      expect(h.live, `${mode} resubmit active`).toHaveLength(1);
      expect(h.released, `${mode} resubmit released`).toEqual([]);
      expect(h.stopped, `${mode} resubmit stopped`).toEqual([]);
    }

    // Non-G4 timeout with temporarily empty assignment list also suspends instead of blindly double-opening
    const l4Delay = createDelayProbeHarness('delay', 'L4');
    await expect(
      l4Delay.provisioner.acquire(
        { hardware: 'L4', idempotencyKey: 'l4-delay-key', autoRetry: true, maxAttempts: 2, sessionName: 'mine-l4' },
        (e) => l4Delay.events.push(e.stage),
      ),
    ).rejects.toThrow();
    expect(l4Delay.getCalls()).toBe(1);
    expect(l4Delay.live).toHaveLength(1);
    expect(l4Delay.released).toEqual([]);
    expect(l4Delay.stopped).toEqual([]);
    expect(l4Delay.events).not.toContain('retrying');
  }, 25_000);

  it('persists delayed unknown-outcome pending record to disk, reveals delayed g4-1 on refresh without releasing/reopening, and blocks same-key resubmit & restart until reconciled', async () => {
    const dir = makeTempDir('p04-24-delay-persist-');
    let calls = 0;
    let assignRound = 0;
    const live: RemoteAssignment[] = [];
    const unassigns: string[][] = [];
    const stopped: string[] = [];
    const events: string[] = [];

    const makeAccounts = () => {
      const store = {
        slotLock: new SlotLock(),
        getActiveAccountId: () => ACCT_ALPHA.id,
        listSaved: () => [ACCT_ALPHA],
        isOAuthInProgress: () => false,
        async syncSlotStatus(): Promise<KeyringSlotStatus> {
          return {
            ok: true,
            keyringAvailable: true,
            hasToken: true,
            activeAccountId: ACCT_ALPHA.id,
            slotEmail: ACCT_ALPHA.email,
            unadoptedEmail: null,
            recoveredPendingAdd: false,
            legacyTokenPresent: false,
          };
        },
        async callHelper(op: string, args: string[] = []) {
          if (op === 'unassign') {
            unassigns.push([...args]);
            return { ok: true, data: {} };
          }
          if (op === 'usage') {
            return {
              ok: true,
              data: { accounts: [{ id: ACCT_ALPHA.id, ok: true, balance: 100, rate: 0, assignments: live.length }] },
            };
          }
          if (op === 'cli-sessions') {
            return { ok: true, data: { sessions: [] } };
          }
          if (op === 'assignments') {
            assignRound += 1;
            const visible = assignRound === 2 ? [] : live;
            return {
              ok: true,
              data: {
                accounts: [{
                  id: ACCT_ALPHA.id,
                  ok: true,
                  assignments: visible.map((a) => ({
                    endpoint: a.endpoint,
                    accelerator: a.accelerator,
                    variant: a.variant,
                    shape: a.shape,
                    proxy_host: a.proxyHost,
                  })),
                }],
              },
            };
          }
          return { ok: true, data: {} };
        },
      };
      return store as unknown as AccountStore;
    };

    const makeProvisioner = (ledger: ColabLedgerStore, accounts: AccountStore) =>
      new ColabProvisioner({
        providerId: 'stelaxis.provider-colab',
        pluginRootDir: 'C:\\fake-plugin',
        getDistro: () => 'Ubuntu-Test',
        getColabPath: () => '/usr/local/bin/colab',
        getPythonPath: () => '/usr/bin/python3',
        keepalive: new WslHostKeepalive(),
        accounts,
        ledger,
        execRunner: createFakeExec({
          runDirectPython: async () => ({ ok: true, exitCode: 0, stdout: 'STELAXIS_GPU:NVIDIA L4, 23034', stderr: '' }),
        }).execRunner,
        getAccountUsage: () => makeUsage(ACCT_ALPHA.id, 100),
        getRemoteAssignments: () => [...live],
        orphanReapGraceMs: 0,
        onStopSession: async (t) => { stopped.push(t.endpoint ?? t.name); },
        onChange: () => {},
        runPatchScript: async () => ({ ok: true, degraded: false, summary: 'patched' }),
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            if (script.includes("'other-l4'")) return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:l4-other\n', stderr: '' };
            return { ok: true, exitCode: 0, stdout: '', stderr: '' };
          }
          calls += 1;
          if (script.includes("'other-l4'")) {
            live.push({ endpoint: 'l4-other', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null });
            return { ok: true, exitCode: 0, stdout: 'created', stderr: '' };
          }
          live.push({ endpoint: `g4-${calls}`, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
          return { ok: false, exitCode: 1, stdout: '', stderr: 'timeout' };
        },
      });

    const ledger1 = new ColabLedgerStore(dir);
    ledger1.updateDefaults({ maxConcurrentSessions: 3, minBalanceCu: 1 });
    const p1 = makeProvisioner(ledger1, makeAccounts());
    const delayReq: ColabAcquireRequest = {
      hardware: 'G4',
      idempotencyKey: 'delay-key-1',
      autoRetry: true,
      maxAttempts: 2,
      sessionName: 'mine-delay',
    };
    await expect(p1.acquire(delayReq, (e) => events.push(e.stage))).rejects.toThrow();
    expect(calls).toBe(1);
    expect(live).toHaveLength(1);
    expect(live[0]?.endpoint).toBe('g4-1');
    expect(unassigns).toEqual([]);
    expect(stopped).toEqual([]);
    expect(events).not.toContain('retrying');
    expect(ledger1.listManaged()).toEqual([]);

    const persistedText = readPersistedJsonBlob(dir);
    expect(persistedText).toContain(ACCT_ALPHA.id);
    expect(persistedText).toContain('delay-key-1');
    expect(persistedText).toContain('mine-delay');
    expect(
      ledger1.listPendingAllocations().some(
        (p) => p.accountId === ACCT_ALPHA.id && p.idempotencyKey === 'delay-key-1' && p.sessionName === 'mine-delay',
      ),
    ).toBe(true);

    // Same-key resubmit before restart MUST be blocked
    await expect(p1.acquire(delayReq, () => {})).rejects.toThrow();
    expect(calls).toBe(1);

    // Simulate process restart: reload ledger from disk and create fresh provisioner + usage tracker
    const ledger2 = new ColabLedgerStore(dir);
    const accounts2 = makeAccounts();
    const p2 = makeProvisioner(ledger2, accounts2);
    const preRestart = await p2.validateStartPreconditions(delayReq);
    expect(preRestart.ok).toBe(false);
    if (!preRestart.ok) expect(preRestart.status).toBe(409);
    await expect(p2.acquire(delayReq, () => {})).rejects.toThrow();
    await expect(p2.acquire({ hardware: 'G4', autoRetry: false, sessionName: 'mine-delay' }, () => {})).rejects.toThrow();
    expect(calls).toBe(1);
    expect(unassigns).toEqual([]);
    expect(stopped).toEqual([]);

    // Refresh via UsageTracker reveals delayed g4-1 without releasing or reopening
    const tracker = new UsageTracker(accounts2, ledger2, 'stelaxis.provider-colab', () => {});
    try {
      const refreshed = await tracker.refreshAll();
      expect(refreshed.sessions.some((s) => s.endpoint === 'g4-1' && s.accountId === ACCT_ALPHA.id)).toBe(true);
      expect(unassigns).toEqual([]);
      expect(stopped).toEqual([]);
      expect(calls).toBe(1);

      // Still blocked on same key / same sessionName until explicitly reconciled
      await expect(p2.acquire(delayReq, () => {})).rejects.toThrow();
      expect(calls).toBe(1);
      expect(live).toHaveLength(1);
      expect(unassigns).toEqual([]);
      expect(stopped).toEqual([]);
    } finally {
      tracker.dispose();
    }

    // Unrelated key on L4 still works cleanly without being blocked by the pending G4
    const other = await p2.acquire(
      { hardware: 'L4', idempotencyKey: 'delay-other-l4', autoRetry: false, sessionName: 'other-l4' },
      () => {},
    );
    expect(other.endpoint).toBe('l4-other');
    expect(calls).toBe(2);
    expect(unassigns).toEqual([]);
    expect(stopped).toEqual([]);
  }, 25_000);

  it('clearly distinguishes definite rejections (503 autoRetry true/false, 412 cooldown, cancel, non-G4 cost protection) from unknown timeout without false pending locks', async () => {
    // 1) 503 with autoRetry: true still queues and retries cleanly without leaving pending lock
    vi.useFakeTimers();
    try {
      let calls503Retry = 0;
      let assign503Retry = 0;
      const events503: string[] = [];
      const h503Retry = createProvisionerHarness({
        prefix: 'p04-24-503-retry-',
        assignmentsByRound: () => {
          assign503Retry += 1;
          return assign503Retry >= 3
            ? [{ endpoint: 'l4-503-retry', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null }]
            : [];
        },
        extraDeps: {
          runWslScript: async (_d, script) => {
            if (script.includes('STELAXIS_STATE_EP:')) {
              return { ok: true, exitCode: 0, stdout: calls503Retry >= 2 ? 'STELAXIS_STATE_EP:l4-503-retry\n' : '', stderr: '' };
            }
            calls503Retry += 1;
            if (calls503Retry === 1) return { ok: false, exitCode: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' };
            return { ok: true, exitCode: 0, stdout: 'created', stderr: '' };
          },
        },
      });
      const p503 = h503Retry.provisioner.acquire(
        { hardware: 'L4', idempotencyKey: 'k-503-retry', autoRetry: true, maxAttempts: 2, retryIntervalSec: 5, sessionName: 's-503-retry' },
        (e) => events503.push(e.stage),
      );
      await vi.advanceTimersByTimeAsync(7500);
      const s503 = await p503;
      expect(s503.endpoint).toBe('l4-503-retry');
      expect(calls503Retry).toBe(2);
      expect(events503).toContain('queued');
      expect(h503Retry.provisioner.listPendingAllocations()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }

    // 2) 503 with autoRetry: false runs strictly once and does NOT poison idempotencyKey with a false pending lock
    let calls503Once = 0;
    let assign503Once = 0;
    const h503Once = createProvisionerHarness({
      prefix: 'p04-24-503-once-',
      assignmentsByRound: () => {
        assign503Once += 1;
        return assign503Once >= 3
          ? [{ endpoint: 'l4-503-after', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null }]
          : [];
      },
      extraDeps: {
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            return { ok: true, exitCode: 0, stdout: calls503Once >= 2 ? 'STELAXIS_STATE_EP:l4-503-after\n' : '', stderr: '' };
          }
          calls503Once += 1;
          if (calls503Once === 1) return { ok: false, exitCode: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' };
          return { ok: true, exitCode: 0, stdout: 'created', stderr: '' };
        },
      },
    });
    const req503Once: ColabAcquireRequest = {
      hardware: 'L4',
      idempotencyKey: 'k-503-once',
      autoRetry: false,
      maxAttempts: 2,
      sessionName: 's-503-once',
    };
    await expect(h503Once.provisioner.acquire(req503Once, () => {})).rejects.toThrow(/503/);
    expect(calls503Once).toBe(1);
    expect(h503Once.provisioner.listPendingAllocations()).toEqual([]);
    const after503 = await h503Once.provisioner.acquire(req503Once, () => {});
    expect(after503.endpoint).toBe('l4-503-after');
    expect(calls503Once).toBe(2);

    // 3) 412 definite rejection cools down the selected tier without a pending lock
    const cd412 = new AccountCooldownTracker({ now: () => Date.now() });
    let swRef412!: { state: { activeAccountId: string | null } };
    let calls412 = 0;
    const h412 = createProvisionerHarness({
      prefix: 'p04-24-412-',
      saved: [ACCT_ALPHA, ACCT_BETA],
      usages: { [ACCT_ALPHA.id]: makeUsage(ACCT_ALPHA.id, 50), [ACCT_BETA.id]: makeUsage(ACCT_BETA.id, 80) },
      assignmentsByRound: (id, round) =>
        id === ACCT_BETA.id && round >= 2
          ? [{ endpoint: 'beta-l4-412-ok', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null }]
          : [],
      extraDeps: {
        cooldowns: cd412,
        listActiveTunnels: () => [],
        switchAccount: async (id) => {
          swRef412.state.activeAccountId = id;
          return ACCT_BETA;
        },
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            return { ok: true, exitCode: 0, stdout: calls412 >= 2 ? 'STELAXIS_STATE_EP:beta-l4-412-ok\n' : '', stderr: '' };
          }
          calls412 += 1;
          if (calls412 === 1) return { ok: false, exitCode: 1, stdout: '', stderr: 'TooManyAssignmentsError: capacity limit' };
          return { ok: true, exitCode: 0, stdout: 'created', stderr: '' };
        },
      },
    });
    swRef412 = h412.accounts;
    const s412Ok = await h412.provisioner.acquire(
      { hardware: 'L4', idempotencyKey: 'k-412-24', autoSwitchAccount: true, autoRetry: false }, () => {},
    );
    expect(s412Ok.accountId).toBe(ACCT_BETA.id);
    expect(s412Ok.endpoint).toBe('beta-l4-412-ok');
    expect(swRef412.state.activeAccountId).toBe(ACCT_BETA.id);
    expect(calls412).toBe(2);
    expect(cd412.getCooldown(ACCT_ALPHA.id, Date.now(), 'L4')?.kind).toBe('412_limit');
    expect(h412.provisioner.listPendingAllocations()).toEqual([]);

    // 4) Pre-alloc cancel does 0 calls, creates no pending lock, and allows clean retry
    const cancelCtrl = new AbortController();
    cancelCtrl.abort();
    let cancelCalls = 0;
    const hCancel = createProvisionerHarness({
      prefix: 'p04-24-cancel-',
      assignmentsByRound: (_id, round) =>
        round >= 2 ? [{ endpoint: 'l4-cancel-ok', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null }] : [],
      extraDeps: {
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:l4-cancel-ok\n', stderr: '' };
          cancelCalls += 1;
          return { ok: true, exitCode: 0, stdout: 'created', stderr: '' };
        },
      },
    });
    await expect(
      hCancel.provisioner.acquire({ hardware: 'L4', idempotencyKey: 'k-cancel-24' }, () => {}, cancelCtrl.signal),
    ).rejects.toThrow(/开卡已取消/);
    expect(cancelCalls).toBe(0);
    expect(hCancel.provisioner.listPendingAllocations()).toEqual([]);
    const afterCancel = await hCancel.provisioner.acquire(
      { hardware: 'L4', idempotencyKey: 'k-cancel-24', autoRetry: false },
      () => {},
    );
    expect(afterCancel.endpoint).toBe('l4-cancel-ok');
    expect(cancelCalls).toBe(1);

    // 5) Normal non-G4 cost protection stays active while delayed pending G4 stays protected from auto release
    const l4Over = makeManaged({ name: 'l4-cost-24', endpoint: 'ep-l4-cost-24', hardware: 'L4', estimatedSpendCu: 25 });
    l4Over.policy.maxSpendCu = 20;
    expect(evaluateSessionCostGuard({ session: l4Over, usage: makeUsage(ACCT_ALPHA.id, 50), nowMs: NOW_MS }).shouldStop).toBe(true);

    const guardDir = makeTempDir('p04-24-release-');
    const guardLedger = new ColabLedgerStore(guardDir);
    guardLedger.upsertManaged(l4Over);
    guardLedger.upsertPendingAllocation({
      id: 'key:delay-guard-24',
      accountId: ACCT_ALPHA.id,
      idempotencyKey: 'delay-guard-24',
      sessionName: 'mine-delay-24',
      hardware: 'G4',
      endpoint: null,
      endpointStatus: 'unknown',
      status: 'pending_verification',
      reason: 'unknown_outcome',
      detail: 'timeout followed by empty remote assignments list',
      createdAtMs: NOW_MS,
      updatedAtMs: NOW_MS,
    });
    const stopCalls: { endpoint?: string; name: string }[] = [];
    const emitted: unknown[] = [];
    const fakeDriver = {
      stopSession: async (target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>) => {
        stopCalls.push({ name: target.name, endpoint: target.endpoint });
      },
    } as unknown as ColabDriver;
    const provider = createColabComputeProvider(
      {
        pluginId: 'stelaxis.provider-colab',
        dataDir: guardDir,
        events: { emit: (ev: unknown) => { emitted.push(ev); }, on: () => ({ dispose: () => {} }) },
      } as unknown as Pick<PluginContext, 'pluginId' | 'events'> & { dataDir?: string },
      fakeDriver,
    );
    let delayedReleaseErr: unknown = null;
    try {
      await provider.release({
        id: 'mine-delay-24',
        name: 'mine-delay-24',
        providerId: 'stelaxis.provider-colab',
        hardware: 'GPU',
        status: 'running',
      });
    } catch (err) {
      delayedReleaseErr = err;
    }
    expect(delayedReleaseErr).toBeInstanceOf(G4ReleaseProtectedError);
    expect((delayedReleaseErr as G4ReleaseProtectedError).code).toBe(G4_AUTO_RELEASE_PROTECTED_CODE);
    expect(stopCalls).toEqual([]);
    expect(emitted).toHaveLength(1);

    await provider.release({
      id: 'l4-cost-24',
      name: 'l4-cost-24',
      providerId: 'stelaxis.provider-colab',
      accountId: ACCT_ALPHA.id,
      endpoint: 'ep-l4-cost-24',
      hardware: 'L4',
      status: 'running',
    });
    expect(stopCalls).toEqual([{ name: 'l4-cost-24', endpoint: 'ep-l4-cost-24' }]);
  });

  it('does not misclassify bare numbers in tracebacks, PIDs, exit statuses, or generic capacity strings as definite rejections under delay mode', async () => {
    const falsePositives = [
      'File "/usr/lib/python3/colab/cli.py", line 503, in new_runtime\nRuntimeError: unexpected empty response',
      'File "/usr/lib/python3/colab/cli.py", line 412, in new_runtime\nRuntimeError: unknown crash',
      'worker pid: 403 exited unexpectedly',
      'process failed with exit status: 503',
      'exit status 400 from wrapper',
      'MemoryError: buffer capacity exceeded in capacity.py',
    ];
    for (const msg of falsePositives) {
      expect(isCapacityQueueError(msg), `503 false positive: ${msg}`).toBe(false);
      expect(isHttp412LimitError(msg), `412 false positive: ${msg}`).toBe(false);
      expect(isNonRetryableAllocationError(msg), `nonRetryable false positive: ${msg}`).toBe(false);
      expect(isDefiniteAllocationRejection(msg), `definiteReject false positive: ${msg}`).toBe(false);
    }

    expect(isCapacityQueueError('HTTP 503 Service Unavailable')).toBe(true);
    expect(isHttp412LimitError('HTTPError: 412 Precondition Failed')).toBe(true);
    expect(isNonRetryableAllocationError('HTTP 403 Forbidden')).toBe(true);
    expect(isDefiniteAllocationRejection('HTTP 429 Too Many Requests')).toBe(true);
    expect(isDefiniteAllocationRejection('quota exceeded')).toBe(true);

    // 1) Traceback with `line 503` under delay mode MUST suspend at calls===1 (never queue/reopen G4)
    let calls503Tb = 0;
    let rounds503Tb = 0;
    const live503Tb: RemoteAssignment[] = [];
    const events503Tb: string[] = [];
    const h503Tb = createProvisionerHarness({
      prefix: 'p04-24-tb503-',
      assignmentsByRound: () => {
        rounds503Tb += 1;
        return rounds503Tb === 2 ? [] : [...live503Tb];
      },
      extraDeps: {
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) return { ok: true, exitCode: 0, stdout: '', stderr: '' };
          calls503Tb += 1;
          live503Tb.push({ endpoint: `g4-tb503-${calls503Tb}`, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
          return {
            ok: false,
            exitCode: 1,
            stdout: '',
            stderr: 'File "/usr/lib/python3/colab/cli.py", line 503, in new_runtime\nRuntimeError: unexpected empty response',
          };
        },
      },
    });
    await expect(
      h503Tb.provisioner.acquire(
        { hardware: 'G4', idempotencyKey: 'tb-503-key', autoRetry: true, maxAttempts: 2, sessionName: 'mine-tb503' },
        (e) => events503Tb.push(e.stage),
      ),
    ).rejects.toThrow();
    expect(calls503Tb).toBe(1);
    expect(live503Tb).toHaveLength(1);
    expect(events503Tb).not.toContain('queued');
    expect(events503Tb).not.toContain('retrying');
    expect(h503Tb.accounts.log.helperCalls.filter((c) => c.op === 'unassign')).toEqual([]);
    expect(h503Tb.stopped).toEqual([]);
    expect(h503Tb.provisioner.listPendingAllocations()).toHaveLength(1);

    // 2) Traceback with `line 412` under delay mode MUST NOT cooldown or auto-switch to open a second G4
    const cd412Tb = new AccountCooldownTracker({ now: () => Date.now() });
    const switches412Tb: string[] = [];
    let calls412Tb = 0;
    let rounds412Tb = 0;
    const live412Tb: RemoteAssignment[] = [];
    const h412Tb = createProvisionerHarness({
      prefix: 'p04-24-tb412-',
      saved: [ACCT_ALPHA, ACCT_BETA],
      usages: { [ACCT_ALPHA.id]: makeUsage(ACCT_ALPHA.id, 50), [ACCT_BETA.id]: makeUsage(ACCT_BETA.id, 80) },
      assignmentsByRound: () => {
        rounds412Tb += 1;
        return rounds412Tb === 2 ? [] : [...live412Tb];
      },
      extraDeps: {
        cooldowns: cd412Tb,
        listActiveTunnels: () => [],
        switchAccount: async (id) => {
          switches412Tb.push(id);
          return ACCT_BETA;
        },
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) return { ok: true, exitCode: 0, stdout: '', stderr: '' };
          calls412Tb += 1;
          live412Tb.push({ endpoint: `g4-tb412-${calls412Tb}`, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
          return {
            ok: false,
            exitCode: 1,
            stdout: '',
            stderr: 'File "/usr/lib/python3/colab/cli.py", line 412, in new_runtime\nRuntimeError: unknown crash',
          };
        },
      },
    });
    await expect(
      h412Tb.provisioner.acquire(
        { hardware: 'G4', idempotencyKey: 'tb-412-key', autoSwitchAccount: true, autoRetry: true, maxAttempts: 2, sessionName: 'mine-tb412' },
        () => {},
      ),
    ).rejects.toThrow();
    expect(calls412Tb).toBe(1);
    expect(live412Tb).toHaveLength(1);
    expect(switches412Tb).toEqual([]);
    expect(cd412Tb.getCooldown(ACCT_ALPHA.id)).toBeNull();
    expect(h412Tb.provisioner.listPendingAllocations()).toHaveLength(1);

    // 3) `worker pid: 403 exited unexpectedly` MUST persist pending lock and block same-key resubmit
    let calls403Pid = 0;
    let rounds403Pid = 0;
    const live403Pid: RemoteAssignment[] = [];
    const h403Pid = createProvisionerHarness({
      prefix: 'p04-24-pid403-',
      assignmentsByRound: () => {
        rounds403Pid += 1;
        return rounds403Pid === 2 ? [] : [...live403Pid];
      },
      extraDeps: {
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) return { ok: true, exitCode: 0, stdout: '', stderr: '' };
          calls403Pid += 1;
          live403Pid.push({ endpoint: `g4-pid403-${calls403Pid}`, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
          return { ok: false, exitCode: 1, stdout: '', stderr: 'worker pid: 403 exited unexpectedly' };
        },
      },
    });
    const reqPid403: ColabAcquireRequest = {
      hardware: 'G4',
      idempotencyKey: 'pid-403-key',
      autoRetry: true,
      maxAttempts: 2,
      sessionName: 'mine-pid403',
    };
    await expect(h403Pid.provisioner.acquire(reqPid403, () => {})).rejects.toThrow();
    await expect(h403Pid.provisioner.acquire(reqPid403, () => {})).rejects.toThrow();
    expect(calls403Pid).toBe(1);
    expect(live403Pid).toHaveLength(1);
    expect(h403Pid.provisioner.listPendingAllocations()).toHaveLength(1);
  });

  it('merges keyless delayed pending records in place during refresh reconciliation without duplicate or zombie endpoint:null locks', async () => {
    // 1) Real ColabLedgerStore + reconcilePendingAllocations
    const dir = makeTempDir('p04-24-keyless-reconcile-');
    let calls = 0;
    let assignRound = 0;
    let stateLookups = 0;
    let revealStateEndpoint = false;
    const live: RemoteAssignment[] = [];
    const unassigns: string[][] = [];
    const stopped: string[] = [];

    const makeProvisioner = (ledger: ColabLedgerStore) =>
      new ColabProvisioner({
        providerId: 'stelaxis.provider-colab',
        pluginRootDir: 'C:\\fake-plugin',
        getDistro: () => 'Ubuntu-Test',
        getColabPath: () => '/usr/local/bin/colab',
        getPythonPath: () => '/usr/bin/python3',
        keepalive: new WslHostKeepalive(),
        accounts: createFakeAccounts({
          saved: [ACCT_ALPHA],
          activeAccountId: ACCT_ALPHA.id,
          callHelperImpl: async (op, args = []) => {
            if (op === 'unassign') {
              unassigns.push([...args]);
              return { ok: true, data: {} };
            }
            if (op === 'assignments') {
              assignRound += 1;
              const visible = assignRound === 2 ? [] : live;
              return {
                ok: true,
                data: {
                  accounts: [{
                    id: ACCT_ALPHA.id,
                    ok: true,
                    assignments: visible.map((a) => ({
                      endpoint: a.endpoint,
                      accelerator: a.accelerator,
                      variant: a.variant,
                      shape: a.shape,
                      proxy_host: a.proxyHost,
                    })),
                  }],
                },
              };
            }
            return { ok: true, data: {} };
          },
        }).store,
        ledger,
        execRunner: createFakeExec().execRunner,
        getAccountUsage: () => makeUsage(ACCT_ALPHA.id, 100),
        getRemoteAssignments: () => [...live],
        orphanReapGraceMs: 0,
        onStopSession: async (t) => { stopped.push(t.endpoint ?? t.name); },
        onChange: () => {},
        runPatchScript: async () => ({ ok: true, degraded: false, summary: 'patched' }),
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            stateLookups += 1;
            return { ok: true, exitCode: 0, stdout: revealStateEndpoint ? 'STELAXIS_STATE_EP:g4-1\n' : '', stderr: '' };
          }
          calls += 1;
          live.push({ endpoint: `g4-${calls}`, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
          return { ok: false, exitCode: 1, stdout: '', stderr: 'timeout' };
        },
      });

    const ledger1 = new ColabLedgerStore(dir);
    ledger1.updateDefaults({ maxConcurrentSessions: 3, minBalanceCu: 1 });
    const p1 = makeProvisioner(ledger1);
    // Keyless UI allocation (no idempotencyKey)
    await expect(
      p1.acquire({ hardware: 'G4', autoRetry: true, maxAttempts: 2, sessionName: 'mine-keyless' }, () => {}),
    ).rejects.toThrow();
    expect(calls).toBe(1);
    const beforeReconcile = ledger1.listPendingAllocations();
    expect(beforeReconcile).toHaveLength(1);
    expect(beforeReconcile[0]).toMatchObject({
      accountId: ACCT_ALPHA.id,
      sessionName: 'mine-keyless',
      endpoint: null,
      endpointStatus: 'unknown',
    });

    // Restart + refresh reconcile discovers g4-1 via state file -> merges IN PLACE (no duplicate!)
    revealStateEndpoint = true;
    const ledger2 = new ColabLedgerStore(dir);
    const p2 = makeProvisioner(ledger2);
    const rep1 = await p2.reconcilePendingAllocations();
    expect(rep1.ok).toBe(true);
    expect(rep1.items).toHaveLength(1);
    expect(rep1.items[0]).toMatchObject({
      state: 'matched_remote',
      matchedEndpoint: 'g4-1',
      enrichedFromStateFile: true,
    });
    const afterReconcile = ledger2.listPendingAllocations();
    expect(afterReconcile).toHaveLength(1);
    expect(afterReconcile[0]).toMatchObject({
      id: beforeReconcile[0]!.id,
      accountId: ACCT_ALPHA.id,
      sessionName: 'mine-keyless',
      endpoint: 'g4-1',
      endpointStatus: 'known',
    });

    // Second reconcile does not re-query state file or create duplicates
    const lookupsAfterFirst = stateLookups;
    const rep2 = await p2.reconcilePendingAllocations();
    expect(rep2.items).toHaveLength(1);
    expect(stateLookups).toBe(lookupsAfterFirst);
    expect(ledger2.listPendingAllocations()).toHaveLength(1);

    // Still blocked before explicit clear
    await expect(
      p2.acquire({ hardware: 'G4', autoRetry: false, sessionName: 'mine-keyless' }, () => {}),
    ).rejects.toThrow();
    expect(calls).toBe(1);
    expect(unassigns).toEqual([]);
    expect(stopped).toEqual([]);

    // Clear by endpoint removes the single merged record cleanly with ZERO zombie endpoint:null left behind
    expect(p2.clearPendingAllocation({ accountId: ACCT_ALPHA.id, endpoint: 'g4-1' })).toBe(true);
    expect(ledger2.listPendingAllocations()).toEqual([]);
    expect(new ColabLedgerStore(dir).listPendingAllocations()).toEqual([]);

    // Clearing a pending G4 does not prove ownership of another unknown GPU.
    const releaseStops: string[] = [];
    const provider = createColabComputeProvider(
      {
        pluginId: 'stelaxis.provider-colab',
        dataDir: dir,
        events: { emit: () => {}, on: () => ({ dispose: () => {} }) },
      } as unknown as Pick<PluginContext, 'pluginId' | 'events'> & { dataDir?: string },
      {
        stopSession: async (target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>) => {
          releaseStops.push(target.endpoint ?? target.name);
        },
      } as unknown as ColabDriver,
    );
    const other = {
      id: 'other-gpu',
      name: 'other-gpu',
      endpoint: 'other-gpu',
      accountId: ACCT_ALPHA.id,
      providerId: 'stelaxis.provider-colab',
      hardware: 'GPU',
      status: 'running' as const,
    };
    await expect(provider.release(other)).rejects.toMatchObject({ code: 'compute_session_changed' });
    expect(releaseStops).toEqual([]);
    // The old pending record must not block a confirmed, unrelated managed L4.
    ledger2.upsertManaged(makeManaged({ name: other.name, endpoint: other.endpoint, hardware: 'L4' }));
    await provider.release({ ...other, hardware: 'L4' });
    expect(releaseStops).toEqual(['other-gpu']);

    // 2) Live-session refresh enrichment (reconcilePendingFromLiveSessions) also merges keyless pending in place
    const dirLive = makeTempDir('p04-24-keyless-live-');
    const ledgerLive = new ColabLedgerStore(dirLive);
    ledgerLive.upsertPendingAllocation({
      id: 'sess:acct-alpha:mine-live',
      accountId: ACCT_ALPHA.id,
      sessionName: 'mine-live',
      hardware: 'G4',
      endpoint: null,
      endpointStatus: 'unknown',
      status: 'pending_verification',
      reason: 'unknown_outcome',
      detail: 'delay',
      createdAtMs: NOW_MS,
      updatedAtMs: NOW_MS,
    });
    reconcilePendingFromLiveSessions(ledgerLive, [{
      id: 'mine-live',
      name: 'mine-live',
      endpoint: 'g4-live-1',
      accountId: ACCT_ALPHA.id,
      providerId: 'stelaxis.provider-colab',
      hardware: 'G4',
      unmanaged: true,
      status: 'running',
    }]);
    expect(ledgerLive.listPendingAllocations()).toHaveLength(1);
    expect(ledgerLive.listPendingAllocations()[0]).toMatchObject({
      id: 'sess:acct-alpha:mine-live',
      endpoint: 'g4-live-1',
      endpointStatus: 'known',
    });
    expect(ledgerLive.clearPendingAllocation({ accountId: ACCT_ALPHA.id, endpoint: 'g4-live-1' })).toBe(true);
    expect(ledgerLive.listPendingAllocations()).toEqual([]);

    // 3) Minimal mock ledger branch (no native upsertPendingAllocation) also merges keyless pending in place
    const mockH = createDelayProbeHarness('delay', 'G4');
    await expect(
      mockH.provisioner.acquire({ hardware: 'G4', autoRetry: true, maxAttempts: 2, sessionName: 'mine-mock' }, () => {}),
    ).rejects.toThrow();
    expect(mockH.provisioner.listPendingAllocations()).toHaveLength(1);
    reconcilePendingFromLiveSessions(
      (mockH.provisioner as unknown as { deps: ProvisionerDeps }).deps.ledger,
      [{
        id: 'mine-mock',
        name: 'mine-mock',
        endpoint: 'g4-1',
        accountId: ACCT_ALPHA.id,
        providerId: 'stelaxis.provider-colab',
        hardware: 'G4',
        unmanaged: true,
        status: 'running',
      }],
    );
    expect(mockH.provisioner.listPendingAllocations()).toHaveLength(1);
    expect(mockH.provisioner.listPendingAllocations()[0]?.endpoint).toBe('g4-1');
    expect(mockH.provisioner.clearPendingAllocation({ accountId: ACCT_ALPHA.id, endpoint: 'g4-1' })).toBe(true);
    expect(mockH.provisioner.listPendingAllocations()).toEqual([]);
  });
});

describe('P04 0025 regressions: post-submit cancel persistence, pre-submit cancel boundaries, throw/concurrency & non-G4 cost protection', () => {
  function createCancelRestartHarness(opts: {
    prefix: string;
    hardware?: 'G4' | 'T4' | 'L4';
    emptyOnSecondRead?: boolean;
    runWslImpl?: (ctx: {
      calls: number;
      script: string;
      signal?: AbortSignal;
      live: RemoteAssignment[];
    }) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string }>;
    stateEndpointRef?: { value: string };
    beforeAssignmentsHook?: (round: number, live: RemoteAssignment[]) => Promise<void> | void;
    runPatchScriptImpl?: () => Promise<{ ok: boolean; degraded: boolean; summary: string }>;
    refreshUsageImpl?: () => Promise<void>;
    initialUsage?: AccountUsageSnapshot | null;
  }) {
    const dir = makeTempDir(opts.prefix);
    const live: RemoteAssignment[] = [];
    const unassigns: string[][] = [];
    const stopped: string[] = [];
    let reads = 0;
    let calls = 0;
    let currentUsage: AccountUsageSnapshot | null =
      opts.initialUsage !== undefined ? opts.initialUsage : makeUsage(ACCT_ALPHA.id, 100);
    const hardware = opts.hardware ?? 'G4';

    const createInstance = (existingDir = dir) => {
      const ledger = new ColabLedgerStore(existingDir);
      ledger.updateDefaults({ maxConcurrentSessions: 3, minBalanceCu: 1 });
      const accountsWrap = createFakeAccounts({
        saved: [ACCT_ALPHA],
        activeAccountId: ACCT_ALPHA.id,
        callHelperImpl: async (op, args = []) => {
          if (op === 'unassign') {
            unassigns.push([...args]);
            return { ok: true, data: {} };
          }
          if (op === 'assignments') {
            reads += 1;
            if (opts.beforeAssignmentsHook) await opts.beforeAssignmentsHook(reads, live);
            const visible = opts.emptyOnSecondRead !== false && reads === 2 ? [] : live;
            return {
              ok: true,
              data: {
                accounts: [{
                  id: ACCT_ALPHA.id,
                  ok: true,
                  assignments: visible.map((a) => ({
                    endpoint: a.endpoint,
                    accelerator: a.accelerator,
                    variant: a.variant,
                    shape: a.shape,
                    proxy_host: a.proxyHost,
                  })),
                }],
              },
            };
          }
          return { ok: true, data: {} };
        },
      });
      const provisioner = new ColabProvisioner({
        providerId: 'stelaxis.provider-colab',
        pluginRootDir: 'C:\\fake-plugin',
        getDistro: () => 'Ubuntu-Test',
        getColabPath: () => '/usr/local/bin/colab',
        getPythonPath: () => '/usr/bin/python3',
        keepalive: new WslHostKeepalive(),
        accounts: accountsWrap.store,
        ledger,
        execRunner: createFakeExec({
          runDirectPython: async () => ({
            ok: true,
            exitCode: 0,
            stdout: hardware === 'G4' ? 'STELAXIS_GPU:NVIDIA RTX PRO 6000 G4, 96000' : `STELAXIS_GPU:NVIDIA ${hardware}, 16384`,
            stderr: '',
          }),
        }).execRunner,
        getAccountUsage: () => currentUsage,
        refreshUsage: opts.refreshUsageImpl
          ? async () => {
              await opts.refreshUsageImpl!();
              currentUsage = makeUsage(ACCT_ALPHA.id, 100);
            }
          : undefined,
        getRemoteAssignments: () => [...live],
        orphanReapGraceMs: 0,
        onStopSession: async (target) => {
          stopped.push(target.endpoint ?? target.name);
        },
        onChange: () => {},
        runPatchScript: opts.runPatchScriptImpl ?? (async () => ({ ok: true, degraded: false, summary: 'patched' })),
        runWslScript: async (_distro, script, runOpts) => {
          if (script.includes('STELAXIS_STATE_EP:')) {
            const ep = opts.stateEndpointRef?.value ?? '';
            return { ok: true, exitCode: 0, stdout: ep ? `STELAXIS_STATE_EP:${ep}\n` : '', stderr: '' };
          }
          calls += 1;
          if (opts.runWslImpl) {
            return opts.runWslImpl({ calls, script, signal: runOpts?.signal, live });
          }
          live.push({
            endpoint: `${hardware.toLowerCase()}-${calls}`,
            accelerator: hardware,
            variant: 'GPU',
            shape: 'STD',
            proxyHost: null,
          });
          return { ok: false, exitCode: 1, stdout: '', stderr: 'timeout' };
        },
      });
      return { ledger, accounts: accountsWrap, provisioner };
    };

    return {
      dir,
      live,
      unassigns,
      stopped,
      getReads: () => reads,
      getCalls: () => calls,
      createInstance,
    };
  }

  it('persists pending allocation on post-submit cancel with temporarily empty assignment list and blocks restart resubmission across same key and same sessionName', async () => {
    for (const stderrVariant of ['timeout', '操作已取消', ''] as const) {
      const ctrl = new AbortController();
      const h = createCancelRestartHarness({
        prefix: 'p04-25-post-cancel-',
        hardware: 'G4',
        runWslImpl: async ({ calls, live }) => {
          live.push({ endpoint: `g4-${calls}`, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
          if (calls === 1) ctrl.abort();
          return { ok: false, exitCode: 1, stdout: '', stderr: stderrVariant };
        },
      });

      const req: ColabAcquireRequest = {
        hardware: 'G4',
        sessionName: 'mine',
        idempotencyKey: 'trial-key-cancel',
        autoRetry: false,
      };
      const inst1 = h.createInstance();
      await expect(inst1.provisioner.acquire(req, () => {}, ctrl.signal), `stderr=${stderrVariant}`).rejects.toThrow();
      expect(h.getCalls(), `step1 calls (${stderrVariant})`).toBe(1);
      expect(h.live, `step1 live (${stderrVariant})`).toHaveLength(1);
      expect(inst1.ledger.listPendingAllocations(), `step1 pending (${stderrVariant})`).toHaveLength(1);
      expect(h.unassigns, `step1 unassigns (${stderrVariant})`).toEqual([]);
      expect(h.stopped, `step1 stopped (${stderrVariant})`).toEqual([]);

      // Simulate process restart with fresh ledger + provisioner reading persisted disk ledger
      const inst2 = h.createInstance();
      expect(inst2.ledger.listPendingAllocations()).toHaveLength(1);
      const pre = await inst2.provisioner.validateStartPreconditions(req);
      expect(pre.ok).toBe(false);
      if (!pre.ok) expect(pre.status).toBe(409);

      // Same-account + same-key + same-name resubmit (autoRetry false & true) and keyless same-name resubmit MUST all be blocked
      await expect(inst2.provisioner.acquire(req, () => {})).rejects.toThrow(/待核清/);
      await expect(inst2.provisioner.acquire({ ...req, autoRetry: true, maxAttempts: 2 }, () => {})).rejects.toThrow(/待核清/);
      await expect(
        inst2.provisioner.acquire({ hardware: 'G4', sessionName: 'mine', autoRetry: false }, () => {}),
      ).rejects.toThrow(/待核清/);

      expect(h.getCalls(), `after restart calls (${stderrVariant})`).toBe(1);
      expect(h.live, `after restart active (${stderrVariant})`).toHaveLength(1);
      expect(inst2.ledger.listPendingAllocations(), `after restart pending (${stderrVariant})`).toHaveLength(1);
      expect(h.unassigns, `after restart unassigns (${stderrVariant})`).toEqual([]);
      expect(h.stopped, `after restart stopped (${stderrVariant})`).toEqual([]);
    }

    // Internal cancelTask(taskId) after runWslScript dispatch also persists pending and blocks restart resubmit
    let instCancelTask!: ReturnType<ReturnType<typeof createCancelRestartHarness>['createInstance']>;
    const hTask = createCancelRestartHarness({
      prefix: 'p04-25-cancel-task-',
      hardware: 'G4',
      runWslImpl: async ({ calls, live }) => {
        live.push({ endpoint: `g4-${calls}`, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
        const active = instCancelTask.provisioner.listActiveTasks();
        if (active[0]) instCancelTask.provisioner.cancelTask(active[0].id);
        return { ok: false, exitCode: 1, stdout: '', stderr: 'timeout' };
      },
    });
    instCancelTask = hTask.createInstance();
    const taskReq: ColabAcquireRequest = { hardware: 'G4', sessionName: 'mine-task', idempotencyKey: 'task-cancel-key', autoRetry: false };
    await expect(instCancelTask.provisioner.acquire(taskReq, () => {})).rejects.toThrow();
    expect(hTask.getCalls()).toBe(1);
    expect(instCancelTask.ledger.listPendingAllocations()).toHaveLength(1);
    const instTaskRestart = hTask.createInstance();
    await expect(instTaskRestart.provisioner.acquire(taskReq, () => {})).rejects.toThrow(/待核清/);
    expect(hTask.getCalls()).toBe(1);
    expect(hTask.live).toHaveLength(1);
    expect(hTask.unassigns).toEqual([]);
    expect(hTask.stopped).toEqual([]);
  });

  it('does not dispatch runWslScript or leave pending lock when cancelled before submit across precheck, patch, before-list, slotLock, and allocationGate checkpoints', async () => {
    const stateRef = { value: '' };

    // 1) Abort during precheck (refreshUsage)
    const ctrlPre = new AbortController();
    const hPre = createCancelRestartHarness({
      prefix: 'p04-25-pre-usage-',
      hardware: 'L4',
      emptyOnSecondRead: false,
      initialUsage: makeUsage(ACCT_ALPHA.id, null, { stale: true }),
      stateEndpointRef: stateRef,
      refreshUsageImpl: async () => { ctrlPre.abort(); },
      runWslImpl: async ({ calls, live }) => {
        const ep = `l4-pre-${calls}`;
        stateRef.value = ep;
        live.push({ endpoint: ep, accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null });
        return { ok: true, exitCode: 0, stdout: `STELAXIS_STATE_EP:${ep}\n`, stderr: '' };
      },
    });
    const instPre = hPre.createInstance();
    const reqPre: ColabAcquireRequest = { hardware: 'L4', sessionName: 'pre-usage-s', idempotencyKey: 'k-pre-usage', autoRetry: false };
    await expect(instPre.provisioner.acquire(reqPre, () => {}, ctrlPre.signal)).rejects.toThrow(/开卡已取消/);
    expect(hPre.getCalls()).toBe(0);
    expect(instPre.ledger.listPendingAllocations()).toEqual([]);
    const okPre = await instPre.provisioner.acquire(reqPre, () => {});
    expect(okPre.endpoint).toBe('l4-pre-1');
    expect(hPre.getCalls()).toBe(1);

    // 2) Abort during ensurePatched()
    const ctrlPatch = new AbortController();
    let patchDone = false;
    const patchStateRef = { value: '' };
    const hPatch = createCancelRestartHarness({
      prefix: 'p04-25-pre-patch-',
      hardware: 'L4',
      emptyOnSecondRead: false,
      stateEndpointRef: patchStateRef,
      runPatchScriptImpl: async () => {
        if (!patchDone) {
          patchDone = true;
          ctrlPatch.abort();
        }
        return { ok: true, degraded: false, summary: 'patched' };
      },
      runWslImpl: async ({ calls, live }) => {
        const ep = `l4-patch-${calls}`;
        patchStateRef.value = ep;
        live.push({ endpoint: ep, accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null });
        return { ok: true, exitCode: 0, stdout: `STELAXIS_STATE_EP:${ep}\n`, stderr: '' };
      },
    });
    const instPatch = hPatch.createInstance();
    const reqPatch: ColabAcquireRequest = { hardware: 'L4', sessionName: 'pre-patch-s', idempotencyKey: 'k-pre-patch', autoRetry: false };
    await expect(instPatch.provisioner.acquire(reqPatch, () => {}, ctrlPatch.signal)).rejects.toThrow(/开卡已取消/);
    expect(hPatch.getCalls()).toBe(0);
    expect(instPatch.ledger.listPendingAllocations()).toEqual([]);
    const okPatch = await instPatch.provisioner.acquire(reqPatch, () => {});
    expect(okPatch.endpoint).toBe('l4-patch-1');
    expect(hPatch.getCalls()).toBe(1);

    // 3) Abort during `before = fetchAccountAssignments`
    const ctrlBefore = new AbortController();
    const beforeStateRef = { value: '' };
    const hBefore = createCancelRestartHarness({
      prefix: 'p04-25-pre-before-',
      hardware: 'G4',
      emptyOnSecondRead: false,
      stateEndpointRef: beforeStateRef,
      beforeAssignmentsHook: async (round) => {
        if (round === 1) ctrlBefore.abort();
      },
      runWslImpl: async ({ calls, live }) => {
        const ep = `g4-before-${calls}`;
        beforeStateRef.value = ep;
        live.push({ endpoint: ep, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
        return { ok: true, exitCode: 0, stdout: `STELAXIS_STATE_EP:${ep}\n`, stderr: '' };
      },
    });
    const instBefore = hBefore.createInstance();
    const reqBefore: ColabAcquireRequest = { hardware: 'G4', sessionName: 'pre-before-s', idempotencyKey: 'k-pre-before', autoRetry: false };
    await expect(instBefore.provisioner.acquire(reqBefore, () => {}, ctrlBefore.signal)).rejects.toThrow(/开卡已取消/);
    expect(hBefore.getCalls()).toBe(0);
    expect(instBefore.ledger.listPendingAllocations()).toEqual([]);
    const okBefore = await instBefore.provisioner.acquire(reqBefore, () => {});
    expect(okBefore.endpoint).toBe('g4-before-1');
    expect(hBefore.getCalls()).toBe(1);

    // 4) Abort while waiting behind slotLock.acquireRead (last moment before runWslScript)
    const ctrlSlot = new AbortController();
    const slotStateRef = { value: '' };
    const hSlot = createCancelRestartHarness({
      prefix: 'p04-25-pre-slot-',
      hardware: 'G4',
      emptyOnSecondRead: false,
      stateEndpointRef: slotStateRef,
      runWslImpl: async ({ calls, live }) => {
        const ep = `g4-slot-${calls}`;
        slotStateRef.value = ep;
        live.push({ endpoint: ep, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
        return { ok: true, exitCode: 0, stdout: `STELAXIS_STATE_EP:${ep}\n`, stderr: '' };
      },
    });
    const instSlot = hSlot.createInstance();
    let releaseWriter!: () => void;
    const writerHold = instSlot.accounts.store.slotLock.acquireWrite(
      () => new Promise<void>((res) => { releaseWriter = res; }),
    );
    const reqSlot: ColabAcquireRequest = { hardware: 'G4', sessionName: 'pre-slot-s', idempotencyKey: 'k-pre-slot', autoRetry: false };
    const pendingSlotAcquire = instSlot.provisioner.acquire(reqSlot, () => {}, ctrlSlot.signal);
    await flushMicrotasks();
    await new Promise((r) => setTimeout(r, 20));
    ctrlSlot.abort();
    releaseWriter();
    await writerHold;
    await expect(pendingSlotAcquire).rejects.toThrow(/开卡已取消/);
    expect(hSlot.getCalls()).toBe(0);
    expect(instSlot.ledger.listPendingAllocations()).toEqual([]);
    const okSlot = await instSlot.provisioner.acquire(reqSlot, () => {});
    expect(okSlot.endpoint).toBe('g4-slot-1');
    expect(hSlot.getCalls()).toBe(1);

    // 5) Abort while queued behind allocationGate
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstEnteredP = new Promise<void>((res) => { firstEntered = res; });
    const gateStateRef = { value: '' };
    const hGate = createCancelRestartHarness({
      prefix: 'p04-25-pre-gate-',
      hardware: 'L4',
      emptyOnSecondRead: false,
      stateEndpointRef: gateStateRef,
      runWslImpl: async ({ calls, live }) => {
        const ep = `l4-gate-${calls}`;
        gateStateRef.value = ep;
        if (calls === 1) {
          firstEntered();
          await new Promise<void>((res) => { releaseFirst = res; });
        }
        live.push({ endpoint: ep, accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null });
        return { ok: true, exitCode: 0, stdout: `STELAXIS_STATE_EP:${ep}\n`, stderr: '' };
      },
    });
    const instGate = hGate.createInstance();
    const pFirst = instGate.provisioner.acquire({ hardware: 'L4', sessionName: 'gate-1', idempotencyKey: 'k-gate-1', autoRetry: false }, () => {});
    await firstEnteredP;
    const ctrlGate2 = new AbortController();
    const reqGate2: ColabAcquireRequest = { hardware: 'L4', sessionName: 'gate-2', idempotencyKey: 'k-gate-2', autoRetry: false };
    const pSecond = instGate.provisioner.acquire(reqGate2, () => {}, ctrlGate2.signal);
    await flushMicrotasks();
    await new Promise((r) => setTimeout(r, 20));
    ctrlGate2.abort();
    releaseFirst();
    await expect(pFirst).resolves.toMatchObject({ endpoint: 'l4-gate-1' });
    await expect(pSecond).rejects.toThrow(/开卡已取消/);
    expect(hGate.getCalls()).toBe(1);
    expect(instGate.ledger.listPendingAllocations()).toEqual([]);
    const okGate2 = await instGate.provisioner.acquire(reqGate2, () => {});
    expect(okGate2.endpoint).toBe('l4-gate-2');
    expect(hGate.getCalls()).toBe(2);
  });

  it('leaves zero pending locks and allows resubmission on definite rejections (503/412/403) even with simultaneous cancel, while failing closed on pseudo status codes', async () => {
    const definiteCases = [
      { label: '503-no-cancel', stderr: 'HTTP 503 Service Unavailable', abortOnFirst: false },
      { label: '503-with-cancel', stderr: 'HTTP 503 Service Unavailable', abortOnFirst: true },
      { label: '412-with-cancel', stderr: 'HTTP 412 Precondition Failed: TooManyAssignmentsError', abortOnFirst: true },
      { label: '403-with-cancel', stderr: 'HTTP 403 Forbidden: RefreshError', abortOnFirst: true },
    ] as const;

    for (const tc of definiteCases) {
      const ctrl = new AbortController();
      const stateRef = { value: '' };
      const h = createCancelRestartHarness({
        prefix: `p04-25-def-${tc.label}-`,
        hardware: 'G4',
        emptyOnSecondRead: false,
        stateEndpointRef: stateRef,
        runWslImpl: async ({ calls, live }) => {
          if (calls === 1) {
            if (tc.abortOnFirst) ctrl.abort();
            return { ok: false, exitCode: 1, stdout: '', stderr: tc.stderr };
          }
          const ep = `g4-ok-${calls}`;
          stateRef.value = ep;
          live.push({ endpoint: ep, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
          return { ok: true, exitCode: 0, stdout: `STELAXIS_STATE_EP:${ep}\n`, stderr: '' };
        },
      });
      const req: ColabAcquireRequest = { hardware: 'G4', sessionName: 'mine-def', idempotencyKey: `key-${tc.label}`, autoRetry: false };
      const inst1 = h.createInstance();
      await expect(inst1.provisioner.acquire(req, () => {}, tc.abortOnFirst ? ctrl.signal : undefined), tc.label).rejects.toThrow();
      expect(h.getCalls(), `${tc.label} step1 calls`).toBe(1);
      expect(inst1.ledger.listPendingAllocations(), `${tc.label} step1 pending`).toEqual([]);
      expect(h.unassigns, `${tc.label} step1 unassigns`).toEqual([]);
      expect(h.stopped, `${tc.label} step1 stopped`).toEqual([]);

      // Restart and resubmit same key -> MUST be allowed and succeed cleanly
      const inst2 = h.createInstance();
      const resumed = await inst2.provisioner.acquire(req, () => {});
      expect(resumed.endpoint, `${tc.label} step2 endpoint`).toBe('g4-ok-2');
      expect(h.getCalls(), `${tc.label} step2 calls`).toBe(2);
      expect(inst2.ledger.listPendingAllocations(), `${tc.label} step2 pending`).toEqual([]);
    }

    // Pseudo status code + simultaneous cancel MUST still fail closed and persist pending
    const ctrlPseudo = new AbortController();
    const hPseudo = createCancelRestartHarness({
      prefix: 'p04-25-pseudo-cancel-',
      hardware: 'G4',
      runWslImpl: async ({ calls, live }) => {
        live.push({ endpoint: `g4-pseudo-${calls}`, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
        if (calls === 1) ctrlPseudo.abort();
        return { ok: false, exitCode: 1, stdout: '', stderr: 'worker pid: 503 exited unexpectedly' };
      },
    });
    const reqPseudo: ColabAcquireRequest = { hardware: 'G4', sessionName: 'mine-pseudo', idempotencyKey: 'key-pseudo-cancel', autoRetry: false };
    const instPseudo1 = hPseudo.createInstance();
    await expect(instPseudo1.provisioner.acquire(reqPseudo, () => {}, ctrlPseudo.signal)).rejects.toThrow();
    expect(instPseudo1.ledger.listPendingAllocations()).toHaveLength(1);
    const instPseudo2 = hPseudo.createInstance();
    await expect(instPseudo2.provisioner.acquire(reqPseudo, () => {})).rejects.toThrow(/待核清/);
    expect(hPseudo.getCalls()).toBe(1);
    expect(hPseudo.live).toHaveLength(1);
    expect(hPseudo.unassigns).toEqual([]);
    expect(hPseudo.stopped).toEqual([]);
  });

  it('reconciles and persists pending allocation when runWslScript throws/rejects after dispatch (both with and without cancel)', async () => {
    for (const withCancel of [false, true] as const) {
      const ctrl = new AbortController();
      const h = createCancelRestartHarness({
        prefix: `p04-25-throw-${withCancel ? 'cancel' : 'bare'}-`,
        hardware: 'G4',
        runWslImpl: async ({ calls, live }) => {
          live.push({ endpoint: `g4-throw-${calls}`, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
          if (withCancel) ctrl.abort();
          throw new Error(withCancel ? 'aborted by transport signal' : 'WSL pipe broken mid-request');
        },
      });
      const req: ColabAcquireRequest = {
        hardware: 'G4',
        sessionName: 'mine-throw',
        idempotencyKey: `key-throw-${withCancel ? 'cancel' : 'bare'}`,
        autoRetry: false,
      };
      const inst1 = h.createInstance();
      await expect(inst1.provisioner.acquire(req, () => {}, withCancel ? ctrl.signal : undefined)).rejects.toThrow();
      expect(h.getCalls()).toBe(1);
      expect(h.live).toHaveLength(1);
      expect(inst1.ledger.listPendingAllocations()).toHaveLength(1);
      expect(h.unassigns).toEqual([]);
      expect(h.stopped).toEqual([]);

      // Restart and resubmit same key -> blocked by persisted pending record
      const inst2 = h.createInstance();
      expect(inst2.ledger.listPendingAllocations()).toHaveLength(1);
      await expect(inst2.provisioner.acquire(req, () => {})).rejects.toThrow(/待核清/);
      expect(h.getCalls()).toBe(1);
      expect(h.live).toHaveLength(1);
      expect(h.unassigns).toEqual([]);
      expect(h.stopped).toEqual([]);
    }
  });

  it('handles cancel/timeout concurrent with reconcilePendingAllocations and delayed endpoint enrichment without losing locks, duplicating records, or stopping instances', async () => {
    for (const keyless of [false, true] as const) {
      const ctrl = new AbortController();
      const stateRef = { value: '' };
      let notifyInAfterCheck!: () => void;
      const inAfterCheckP = new Promise<void>((res) => { notifyInAfterCheck = res; });
      let releaseAfterCheck!: () => void;
      const releaseAfterCheckP = new Promise<void>((res) => { releaseAfterCheck = res; });

      const h = createCancelRestartHarness({
        prefix: `p04-25-concurrent-${keyless ? 'keyless' : 'keyed'}-`,
        hardware: 'G4',
        stateEndpointRef: stateRef,
        beforeAssignmentsHook: async (round) => {
          if (round === 2) {
            notifyInAfterCheck();
            await releaseAfterCheckP;
          }
        },
        runWslImpl: async ({ calls, live }) => {
          live.push({ endpoint: `g4-conc-${calls}`, accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
          ctrl.abort();
          return { ok: false, exitCode: 1, stdout: '', stderr: 'timeout' };
        },
      });
      const inst = h.createInstance();
      const req: ColabAcquireRequest = {
        hardware: 'G4',
        sessionName: 'mine-conc',
        ...(keyless ? {} : { idempotencyKey: 'key-conc-1' }),
        autoRetry: false,
      };

      const acqPromise = inst.provisioner.acquire(req, () => {}, ctrl.signal).catch((err: unknown) => err);
      await inAfterCheckP;
      // Trigger concurrent refresh reconciliation while acquire failure-check is in flight
      const concurrentRep = inst.provisioner.reconcilePendingAllocations();
      releaseAfterCheck();
      const [acqErr, repDuring] = await Promise.all([acqPromise, concurrentRep]);
      expect(acqErr).toBeInstanceOf(Error);
      expect(repDuring.ok).toBe(true);

      const pendingAfterCancel = inst.ledger.listPendingAllocations();
      expect(pendingAfterCancel).toHaveLength(1);
      const originalId = pendingAfterCancel[0]!.id;
      expect(pendingAfterCancel[0]).toMatchObject({
        accountId: ACCT_ALPHA.id,
        sessionName: 'mine-conc',
        endpoint: null,
        endpointStatus: 'unknown',
      });
      expect(h.getCalls()).toBe(1);
      expect(h.unassigns).toEqual([]);
      expect(h.stopped).toEqual([]);

      // Delayed endpoint now appears in state file + remote assignments -> concurrent reconciles & live-session refresh enrich IN PLACE
      stateRef.value = 'g4-conc-1';
      const [repA, repB] = await Promise.all([
        inst.provisioner.reconcilePendingAllocations(),
        inst.provisioner.reconcilePendingAllocations(),
      ]);
      expect(repA.ok).toBe(true);
      expect(repB.ok).toBe(true);
      reconcilePendingFromLiveSessions(inst.ledger, [{
        id: 'mine-conc',
        name: 'mine-conc',
        endpoint: 'g4-conc-1',
        accountId: ACCT_ALPHA.id,
        providerId: 'stelaxis.provider-colab',
        hardware: 'G4',
        unmanaged: true,
        status: 'running',
      }]);

      const enriched = inst.ledger.listPendingAllocations();
      expect(enriched).toHaveLength(1);
      expect(enriched[0]).toMatchObject({
        id: originalId,
        accountId: ACCT_ALPHA.id,
        sessionName: 'mine-conc',
        endpoint: 'g4-conc-1',
        endpointStatus: 'known',
      });
      expect(h.unassigns).toEqual([]);
      expect(h.stopped).toEqual([]);

      // Resubmit remains blocked until explicitly cleared
      await expect(inst.provisioner.acquire(req, () => {})).rejects.toThrow(/待核清/);
      expect(h.getCalls()).toBe(1);
      expect(inst.provisioner.clearPendingAllocation({ accountId: ACCT_ALPHA.id, endpoint: 'g4-conc-1' })).toBe(true);
      expect(inst.ledger.listPendingAllocations()).toEqual([]);
    }
  });

  it('protects non-G4 (T4/GPU) against duplicate allocation on post-submit cancel/delay, preserves cost protection on post-alloc cancel, and never mistakenly releases delayed unknown-endpoint G4', async () => {
    // 1) T4 post-submit cancel + temporarily empty list -> persists pending, zero release/stop, blocks restart duplicate open
    const ctrlT4 = new AbortController();
    const hT4 = createCancelRestartHarness({
      prefix: 'p04-25-t4-cancel-',
      hardware: 'T4',
      runWslImpl: async ({ calls, live }) => {
        live.push({ endpoint: `t4-${calls}`, accelerator: 'T4', variant: 'GPU', shape: 'STD', proxyHost: null });
        if (calls === 1) ctrlT4.abort();
        return { ok: false, exitCode: 1, stdout: '', stderr: 'timeout' };
      },
    });
    const reqT4: ColabAcquireRequest = { hardware: 'T4', sessionName: 'mine-t4', idempotencyKey: 'key-t4-cancel', autoRetry: false };
    const instT4a = hT4.createInstance();
    await expect(instT4a.provisioner.acquire(reqT4, () => {}, ctrlT4.signal)).rejects.toThrow();
    expect(hT4.getCalls()).toBe(1);
    expect(hT4.live).toHaveLength(1);
    expect(instT4a.ledger.listPendingAllocations()).toHaveLength(1);
    expect(hT4.unassigns).toEqual([]);
    expect(hT4.stopped).toEqual([]);

    const instT4b = hT4.createInstance();
    await expect(instT4b.provisioner.acquire(reqT4, () => {})).rejects.toThrow(/待核清/);
    expect(hT4.getCalls()).toBe(1);
    expect(hT4.live).toHaveLength(1);
    expect(hT4.unassigns).toEqual([]);
    expect(hT4.stopped).toEqual([]);

    // 2) runWslScript succeeds ({ok:true} + proven endpoint) then abort hits during post-alloc probe:
    //    - T4 releases proven endpoint for cost protection (pending: 0, stopped: ['t4-post-1'])
    //    - G4 preserves instance without stopSession and records pending (pending: 1, stopped: [])
    const ctrlPostT4 = new AbortController();
    const hPostT4 = createProvisionerHarness({
      prefix: 'p04-25-post-abort-t4-',
      assignmentsByRound: (_id, round) =>
        round >= 2 ? [{ endpoint: 't4-post-1', accelerator: 'T4', variant: 'GPU', shape: 'STD', proxyHost: null }] : [],
      execOverrides: {
        runDirectPython: async () => {
          ctrlPostT4.abort();
          return { ok: true, exitCode: 0, stdout: 'STELAXIS_GPU:NVIDIA T4, 15360', stderr: '' };
        },
      },
      extraDeps: {
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:t4-post-1\n', stderr: '' };
          return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:t4-post-1\n', stderr: '' };
        },
      },
    });
    await expect(
      hPostT4.provisioner.acquire({ hardware: 'T4', sessionName: 't4-post', idempotencyKey: 'k-post-t4', autoRetry: false }, () => {}, ctrlPostT4.signal),
    ).rejects.toThrow(/开卡已取消/);
    expect(hPostT4.stopped.map((s) => s.endpoint)).toEqual(['t4-post-1']);
    expect(hPostT4.ledger.listPendingAllocations()).toEqual([]);

    const ctrlPostG4 = new AbortController();
    const hPostG4 = createProvisionerHarness({
      prefix: 'p04-25-post-abort-g4-',
      assignmentsByRound: (_id, round) =>
        round >= 2 ? [{ endpoint: 'g4-post-1', accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null }] : [],
      execOverrides: {
        runDirectPython: async () => {
          ctrlPostG4.abort();
          return { ok: true, exitCode: 0, stdout: 'STELAXIS_GPU:NVIDIA RTX PRO 6000 G4, 96000', stderr: '' };
        },
      },
      extraDeps: {
        runWslScript: async (_d, script) => {
          if (script.includes('STELAXIS_STATE_EP:')) return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:g4-post-1\n', stderr: '' };
          return { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:g4-post-1\n', stderr: '' };
        },
      },
    });
    await expect(
      hPostG4.provisioner.acquire({ hardware: 'G4', sessionName: 'g4-post', idempotencyKey: 'k-post-g4', autoRetry: false }, () => {}, ctrlPostG4.signal),
    ).rejects.toThrow(/G4 实例 g4-post-1/);
    expect(hPostG4.stopped).toEqual([]);
    expect(hPostG4.ledger.listPendingAllocations()).toHaveLength(1);
    expect(hPostG4.ledger.listPendingAllocations()[0]).toMatchObject({
      endpoint: 'g4-post-1',
      reason: 'g4_post_alloc_aborted',
    });

    // 3) Existing delayed unknown-endpoint G4: generic GPU release is blocked (never mistakenly released),
    //    explicit managed/non-G4 T4 release still works for cost protection, and a failing T4 alloc never reaps delayed G4
    const dirGuard = makeTempDir('p04-25-g4-t4-guard-');
    const ledgerGuard = new ColabLedgerStore(dirGuard);
    ledgerGuard.upsertPendingAllocation({
      id: 'key:delayed-unknown-g4',
      accountId: ACCT_ALPHA.id,
      idempotencyKey: 'delayed-unknown-g4',
      sessionName: 'mine-delayed-g4',
      hardware: 'G4',
      endpoint: null,
      endpointStatus: 'unknown',
      status: 'pending_verification',
      reason: 'unknown_outcome',
      detail: 'post-submit cancel with empty first list',
      createdAtMs: NOW_MS,
      updatedAtMs: NOW_MS,
    });
    ledgerGuard.upsertManaged(makeManaged({ name: 't4-managed', endpoint: 'ep-t4-managed', hardware: 'T4', gpuName: 'NVIDIA T4' }));

    const releaseStops: string[] = [];
    const provider = createColabComputeProvider(
      {
        pluginId: 'stelaxis.provider-colab',
        dataDir: dirGuard,
        events: { emit: () => {}, on: () => ({ dispose: () => {} }) },
      } as unknown as Pick<PluginContext, 'pluginId' | 'events'> & { dataDir?: string },
      {
        stopSession: async (target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>) => {
          releaseStops.push(target.endpoint ?? target.name);
        },
      } as unknown as ColabDriver,
    );

    // Unmanaged generic GPU on same account could be the delayed unknown-endpoint G4 -> MUST reject release
    await expect(
      provider.release({
        id: 'g4-delayed-ep',
        name: 'g4-delayed-ep',
        endpoint: 'g4-delayed-ep',
        accountId: ACCT_ALPHA.id,
        providerId: 'stelaxis.provider-colab',
        hardware: 'GPU',
        status: 'running',
      }),
    ).rejects.toThrow(G4ReleaseProtectedError);
    expect(releaseStops).toEqual([]);

    // Explicit T4 managed session still releases cleanly for cost protection
    await provider.release({
      id: 't4-managed',
      name: 't4-managed',
      endpoint: 'ep-t4-managed',
      accountId: ACCT_ALPHA.id,
      providerId: 'stelaxis.provider-colab',
      hardware: 'T4',
      gpuName: 'NVIDIA T4',
      status: 'running',
    });
    expect(releaseStops).toEqual(['ep-t4-managed']);

    // A T4 post-submit cancel when a delayed unlinked G4 endpoint appears concurrently MUST NEVER unassign/stop the G4
    const ctrlMix = new AbortController();
    const hMix = createCancelRestartHarness({
      prefix: 'p04-25-t4-vs-delayed-g4-',
      hardware: 'T4',
      emptyOnSecondRead: false,
      runWslImpl: async ({ live }) => {
        live.push({ endpoint: 'g4-delayed-unlinked', accelerator: 'G4', variant: 'GPU', shape: 'STD', proxyHost: null });
        ctrlMix.abort();
        return { ok: false, exitCode: 1, stdout: '', stderr: 'timeout' };
      },
    });
    const instMix = hMix.createInstance();
    await expect(
      instMix.provisioner.acquire({ hardware: 'T4', sessionName: 't4-mix', idempotencyKey: 'k-t4-mix', autoRetry: false }, () => {}, ctrlMix.signal),
    ).rejects.toThrow();
    expect(hMix.unassigns).toEqual([]);
    expect(hMix.stopped).toEqual([]);
    expect(instMix.ledger.listPendingAllocations()).toHaveLength(1);
  });
});

describe('P16 verified account-bound Colab allocation', () => {
  const boundRequest: ColabAcquireRequest = { hardware: 'L4', expectedAccountId: ACCT_ALPHA.id };
  const accepted = { endpoint: 'm-s-bound-alpha', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null };
  const acceptedResult = { ok: true, exitCode: 0, stdout: 'STELAXIS_STATE_EP:' + accepted.endpoint + '\n', stderr: '' };

  it('rejects mismatched and invalid explicit accounts before assignment or patching', async () => {
    const h = createProvisionerHarness({ prefix: 'p16-bound-wrong-', saved: [ACCT_ALPHA, ACCT_BETA], activeAccountId: ACCT_BETA.id });
    expect(await h.provisioner.validateStartPreconditions(boundRequest)).toMatchObject({ ok: false, status: 409 });
    await expect(h.provisioner.acquire(boundRequest, () => {})).rejects.toThrow(/核准账号不一致/);
    await expect(h.provisioner.acquire({ ...boundRequest, expectedAccountId: ' ' }, () => {})).rejects.toThrow(/账号标识无效/);
    expect(h.wslLog).toEqual([]);
    expect(h.getPatchCalls()).toBe(0);
    expect(h.stopped).toEqual([]);
  });

  it('uses both the approved state file and the assignment credential guard', async () => {
    const commands: string[] = [];
    const h = createProvisionerHarness({
      prefix: 'p16-bound-good-',
      assignmentsByRound: (id, round) => id === ACCT_ALPHA.id && round >= 2 ? [accepted] : [],
      extraDeps: {
        runWslScript: async (_distro, script) => { commands.push(script); return acceptedResult; },
      },
    });
    const session = await h.provisioner.acquire({ ...boundRequest, expectedAccountId: ' ' + ACCT_ALPHA.id + ' ', autoRetry: false }, () => {});
    expect(session.accountId).toBe(ACCT_ALPHA.id);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain('/acct-alpha/sessions.json');
    expect(commands[0]?.replaceAll("'\\''", "'")).toMatch(/stelaxis_bound_alloc\.py' 'acct-alpha' --config "\$STATE" 'new'/);
    expect(h.stopped).toEqual([]);
  });

  it('checks active identity inside dispatch even after successful preconditions', async () => {
    const h = createProvisionerHarness({ prefix: 'p16-bound-late-', saved: [ACCT_ALPHA, ACCT_BETA] });
    expect(await h.provisioner.validateStartPreconditions(boundRequest)).toEqual({ ok: true });
    await expect(h.provisioner.acquire(boundRequest, (event) => {
      if (event.stage === 'allocating') h.accounts.state.activeAccountId = ACCT_BETA.id;
    })).rejects.toThrow(/活跃 Google 账号已切换/);
    expect(h.wslLog).toEqual([]);
    expect(h.stopped).toEqual([]);
  });

  it('does not retry or reconcile a proven Python refusal before assignment', async () => {
    let dispatches = 0;
    const h = createProvisionerHarness({
      prefix: 'p16-bound-refusal-',
      extraDeps: {
        runWslScript: async () => {
          dispatches += 1;
          return { ok: false, exitCode: 77, stdout: '', stderr: '[stelaxis] bound allocation refused\n' };
        },
      },
    });
    await expect(h.provisioner.acquire({ ...boundRequest, autoRetry: true, maxAttempts: 3 }, () => {})).rejects.toThrow(/确认核准账号/);
    expect(dispatches).toBe(1);
    expect(h.provisioner.listPendingAllocations()).toEqual([]);
    expect(h.stopped).toEqual([]);
  });

  it('cannot switch a bound request for low balance or HTTP 412', async () => {
    const switched = vi.fn(async () => ACCT_BETA);
    const lowBalance = createProvisionerHarness({
      prefix: 'p16-bound-balance-', saved: [ACCT_ALPHA, ACCT_BETA],
      usages: { [ACCT_ALPHA.id]: makeUsage(ACCT_ALPHA.id, 1), [ACCT_BETA.id]: makeUsage(ACCT_BETA.id, 80) },
      extraDeps: { switchAccount: switched },
    });
    await expect(lowBalance.provisioner.acquire({ ...boundRequest, minBalanceCu: 10, autoSwitchAccount: true }, () => {})).rejects.toThrow(/余额/);
    expect(lowBalance.wslLog).toEqual([]);
    const attempted: string[] = [];
    const limit = createProvisionerHarness({
      prefix: 'p16-bound-limit-', saved: [ACCT_ALPHA, ACCT_BETA],
      extraDeps: {
        switchAccount: switched,
        runWslScript: async (_d, script) => {
          attempted.push(script);
          return { ok: false, exitCode: 1, stdout: '', stderr: 'TooManyAssignmentsError: capacity limit' };
        },
      },
    });
    await expect(limit.provisioner.acquire({ ...boundRequest, autoSwitchAccount: true, autoRetry: false }, () => {})).rejects.toThrow(/TooManyAssignmentsError/);
    expect(attempted).toHaveLength(1);
    expect(switched).not.toHaveBeenCalled();
    expect(limit.stopped).toEqual([]);
  });

  it('rechecks the same approved account before an ordinary capacity retry', async () => {
    vi.useFakeTimers();
    try {
      const attempted: string[] = [];
      const h = createProvisionerHarness({
        prefix: 'p16-bound-retry-', saved: [ACCT_ALPHA, ACCT_BETA],
        extraDeps: {
          runWslScript: async (_d, script) => {
            attempted.push(script);
            return { ok: false, exitCode: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' };
          },
        },
      });
      const result = h.provisioner.acquire({ ...boundRequest, autoRetry: true, autoSwitchAccount: true, retryIntervalSec: 5 }, (event) => {
        if (event.stage === 'queued') h.accounts.state.activeAccountId = ACCT_BETA.id;
      });
      const checked = expect(result).rejects.toThrow(/活跃 Google 账号已切换/);
      await vi.advanceTimersByTimeAsync(7_500);
      await checked;
      expect(attempted).toHaveLength(1);
      expect(attempted[0]).toContain('/acct-alpha/sessions.json');
      expect(h.stopped).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('does not attach a bound request to the same key from an unbound pending allocation', async () => {
    let unblock!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => { unblock = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const h = createProvisionerHarness({
      prefix: 'p16-bound-inflight-', assignmentsByRound: (_id, round) => round >= 2 ? [accepted] : [],
      extraDeps: {
        runPatchScript: async () => { markStarted(); await gate; return { ok: true, degraded: false, summary: 'mock patch' }; },
        runWslScript: async () => acceptedResult,
      },
    });
    const pending = h.provisioner.acquire({ hardware: 'L4', idempotencyKey: 'pending-key' }, () => {});
    try {
      await started;
      await expect(h.provisioner.acquire({ ...boundRequest, idempotencyKey: 'pending-key' }, () => {})).rejects.toThrow(/未绑定核准账号/);
    } finally { unblock(); }
    await expect(pending).resolves.toMatchObject({ accountId: ACCT_ALPHA.id });
  });

  it.each([
    ['matching', 0, 1], ['wrong-slot-before', 77, 0], ['wrong-client', 77, 0],
    ['wrong-slot-at-assign', 77, 0], ['client-mutated-at-assign', 77, 0],
    ['wrong-cached-before', 0, 1], ['wrong-cached-at-assign', 0, 1],
    ['unrecognized-session', 77, 0], ['second-assignment', 78, 1],
  ] as const)('guarded WSL CLI fixture %s', (mode, exitCode, assignments) => {
    const fixture = path.resolve(__dirname, 'fixtures', 'bound_allocation_stub.py');
    const guard = path.resolve(__dirname, '..', 'scripts', 'stelaxis_bound_alloc.py');
    const python = process.platform === 'win32' ? 'python.exe' : 'python3';
    const result = spawnSync(python, ['-I', '-B', '-S', fixture, guard, mode], { encoding: 'utf8', timeout: 8_000 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(exitCode);
    expect((result.stdout.match(/^FAKE_ASSIGNMENT$/gm) ?? []).length).toBe(assignments);
    expect(result.stdout + result.stderr).not.toMatch(/FAKE_WRONG_ACCOUNT_ASSIGNMENT|SYNTHETIC_(?:(?:ALPHA|BETA)_CREDENTIAL|FOREIGN_BEARER)/);
  });
});

