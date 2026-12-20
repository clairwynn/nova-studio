import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SlotLock } from '../src/accountStore.js';
import { computeNextAutoStopDeadline, evaluateSessionCostGuard } from '../src/costGuard.js';
import { ColabLedgerStore, DEFAULT_COLAB_SETTINGS, hardwareRateKey, type ManagedSessionRecord } from '../src/ledger.js';
import {
  buildColabNewArgs,
  diffNewEndpoints,
  isCapacityQueueError,
  isNonRetryableAllocationError,
  validateSessionName,
} from '../src/provisioner.js';
import { buildSshTunnelScript, validateTunnelPorts } from '../src/tunnelManager.js';
import {
  advanceManagedSpend,
  attributeSessionRates,
  extractRegionFromProxyHost,
  PUBLISHED_RATES_CU_PER_HOUR,
} from '../src/usageTracker.js';
import { assertAccountId, assertOptionalHealthPath } from '../src/validators.js';
import { buildAccountStatePathExpr, filterUsableWslDistros, isCliVersionSupported } from '../src/wslHost.js';
import {
  BRIDGE_MAGIC,
  BridgeFrameDecoder,
  encodeBridgeFrame,
  FRAME_DATA,
  FRAME_READY,
  parseProxyEndpoint,
  parseWindowsProxyServer,
} from '../src/wslProxyBridge.js';
import { buildColabDownloadCommand, buildColabUploadCommand } from '../src/wslTransfer.js';
import {
  buildColabCmdSnippet,
  buildRemoteSha256VerifyCmd,
  formatDriveMountError,
  shellQuote,
  winPathToWsl,
} from '../src/wslTransport.js';

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('provider-colab native standalone engine invariants', () => {
  it('enforces CLI version >= 0.8.1 and uses independent nova-studio namespace', () => {
    expect(isCliVersionSupported('google-colab-cli 0.8.1')).toBe(true);
    expect(isCliVersionSupported('0.9.0')).toBe(true);
    expect(isCliVersionSupported('0.8.0')).toBe(false);
    expect(isCliVersionSupported(null)).toBe(false);

    const snippet = buildColabCmdSnippet('nova-l4-1', 'a1234567890', '/usr/local/bin/colab', 'http://127.0.0.1:7890');
    expect(snippet).toContain('nova-studio/accounts/a1234567890/sessions.json');
    expect(snippet).toContain("HTTP_PROXY=\"$NOVA_PROXY\"");
    expect(snippet).toContain("all_proxy=\"$NOVA_PROXY\"");
    expect(snippet).not.toContain('colab-playground');
  });

  it('passes -s <sessionName> on colab upload & download commands', () => {
    const up = buildColabUploadCommand('nova-l4-1', '/mnt/d/data.tar', '/content/data.tar');
    const dl = buildColabDownloadCommand('nova-l4-1', '/content/out.tar', '/mnt/d/out.tar');
    expect(up).toContain("upload -s 'nova-l4-1' '/mnt/d/data.tar' '/content/data.tar'");
    expect(dl).toContain("download -s 'nova-l4-1' '/content/out.tar' '/mnt/d/out.tar'");
  });

  it('blocks shell injection / path traversal in accountId and SSRF in healthPath', () => {
    expect(assertAccountId('a1234567890')).toBe('a1234567890');
    expect(() => assertAccountId('../etc')).toThrow();
    expect(() => assertAccountId('a1$(whoami)')).toThrow();
    expect(() => assertAccountId('a1";id;"')).toThrow();
    expect(() => buildAccountStatePathExpr('a1`id`')).toThrow();
    expect(() => buildColabCmdSnippet('s1', '../bad')).toThrow();

    expect(assertOptionalHealthPath('/system_stats')).toBe('/system_stats');
    expect(assertOptionalHealthPath('')).toBeUndefined();
    expect(() => assertOptionalHealthPath('@169.254.169.254/latest')).toThrow();
    expect(() => assertOptionalHealthPath('//evil.com/x')).toThrow();
    expect(() => assertOptionalHealthPath('/bad path')).toThrow();
  });

  it('persists ledger, measured rates, and all 15 guard defaults atomically', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-ledger-'));
    tmpDirs.push(dir);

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

  it('attributes CU burn rates and never freezes estimatedSpendCu across >= 1h gaps', () => {
    expect(extractRegionFromProxyHost('8080-m-s-xyz-b.us-west1.prod.r.colab.dev')).toBe('us-west1');
    expect(PUBLISHED_RATES_CU_PER_HOUR['L4']).toBeCloseTo(1.54);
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

    // Gap of 2.5 hours must accumulate spend AND advance lastSpendTickMs instead of freezing forever
    const t0 = 1_700_000_000_000;
    const t1 = t0 + 2.5 * 3_600_000;
    const step1 = advanceManagedSpend({
      estimatedSpendCu: 1.0,
      lastSpendTickMs: t0,
      rateCuPerHour: 2.0,
      nowMs: t1,
    });
    expect(step1.changed).toBe(true);
    expect(step1.estimatedSpendCu).toBeCloseTo(6.0);
    expect(step1.lastSpendTickMs).toBe(t1);
  });

  it('evaluates Layer-2 Cost Guard warnings (80%) and hard stop triggers (100%)', () => {
    const now = Date.now();
    const base: ManagedSessionRecord = {
      name: 'nova-l4-1',
      accountId: 'a1',
      endpoint: 'm-s-1',
      hardware: 'L4',
      highMem: false,
      startedAtMs: now - 3_600_000,
      policy: {
        maxRuntimeSec: 7200,
        idleTimeoutSec: null,
        maxSpendCu: 10,
        minBalanceCu: 5,
        winddownGraceSec: 300,
      },
      autoStopAtMs: now + 3_600_000,
      watchdogArmed: true,
      driveMounted: false,
      estimatedSpendCu: 8.5,
      lastSpendTickMs: now,
      guardWarnings: [],
    };

    const warnRes = evaluateSessionCostGuard({
      session: base,
      usage: { accountId: 'a1', balanceCu: 20, burnRateCuPerHour: 1.5, assignmentsCount: 1, etaHours: 13, updatedAt: now, stale: false, history: [] },
      nowMs: now,
    });
    expect(warnRes.shouldStop).toBe(false);
    expect(warnRes.warnings.some((w) => w.includes('8.50 / 10'))).toBe(true);

    const stopSpend = evaluateSessionCostGuard({
      session: { ...base, estimatedSpendCu: 10.1 },
      usage: { accountId: 'a1', balanceCu: 20, burnRateCuPerHour: 1.5, assignmentsCount: 1, etaHours: 13, updatedAt: now, stale: false, history: [] },
      nowMs: now,
    });
    expect(stopSpend.shouldStop).toBe(true);

    const stopFloor = evaluateSessionCostGuard({
      session: { ...base, estimatedSpendCu: 2 },
      usage: { accountId: 'a1', balanceCu: 4.9, burnRateCuPerHour: 1.5, assignmentsCount: 1, etaHours: 3, updatedAt: now, stale: false, history: [] },
      nowMs: now,
    });
    expect(stopFloor.shouldStop).toBe(true);
  });

  it('prevents sliding workload keepalive from compounding +2h infinitely across 15m ticks', () => {
    const start = 1_700_000_000_000;
    let deadline = start + 7200_000;
    // Simulate 16 ticks (4 hours of training, every 15 minutes)
    for (let tick = 1; tick <= 16; tick++) {
      const now = start + tick * 15 * 60_000;
      deadline = computeNextAutoStopDeadline({
        nowMs: now,
        currentAutoStopAtMs: deadline,
        durationSec: 7200,
        mode: 'sliding',
      });
    }
    const endNow = start + 4 * 3_600_000;
    // Must stay ~2h ahead of endNow, NEVER 34h ahead
    expect(deadline - endNow).toBe(7200_000);

    // Additive manual extend still adds +2h onto current deadline
    const manual = computeNextAutoStopDeadline({
      nowMs: endNow,
      currentAutoStopAtMs: deadline,
      durationSec: 7200,
      mode: 'additive',
    });
    expect(manual - endNow).toBe(14_400_000);
  });

  it('validates provisioning args (uppercase TPU, --high-mem), 503 vs 412 detection, and orphan diffs', () => {
    expect(validateSessionName('nova-l4_01.dev')).toBe(true);
    expect(validateSessionName('../bad')).toBe(false);
    expect(buildColabNewArgs({ sessionName: 's1', hardware: 'L4', highMem: true })).toEqual(['new', '-s', 's1', '--gpu', 'L4']);
    expect(buildColabNewArgs({ sessionName: 's2', hardware: 'A100', highMem: true })).toEqual([
      'new',
      '-s',
      's2',
      '--gpu',
      'A100',
      '--high-mem',
    ]);
    expect(buildColabNewArgs({ sessionName: 's3', hardware: 'V6E1' })).toEqual(['new', '-s', 's3', '--tpu', 'V6E1']);
    expect(buildColabNewArgs({ sessionName: 's4', hardware: 'V5E1' })).toEqual(['new', '-s', 's4', '--tpu', 'V5E1']);

    // HTTP 412 TooManyAssignmentsError contains the word "capacity" and must NOT be treated as 503 queue!
    expect(
      isCapacityQueueError('TooManyAssignmentsError: too many active sessions, or a temporary usage or capacity limit'),
    ).toBe(false);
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
      sessionName: 'nova-l4-1',
      accountId: 'a1',
      localPort: 8188,
      remotePort: 8188,
      proxyGuardWslPath: '/mnt/d/云端/scripts/nova_proxy_guard.py',
      proxyUrl: 'http://127.0.0.1:7890',
      forceSshSlot: true,
    });
    expect(script).toContain('-F /dev/null');
    expect(script).toContain('nova_proxy_guard.py');
    expect(script).toContain('exec 3<&0');
    expect(script).toContain('cat <&3');
    expect(script).toContain('</dev/null &');
    expect(script).toContain('wait "$SSH_PID" || RC=$?');
    // Must use POSIX single-quoting (never bash ${VAR@Q} which breaks /bin/sh on non-ASCII paths!)
    expect(script).not.toContain('@Q}');
    expect(script).toContain('sq()');
    expect(script).toContain('PYTHONSAFEPATH=1');
    expect(script).not.toContain(' -P ');
    expect(script).toContain('%%');
    expect(script).toContain('--force');
    expect(script).toContain('HTTP_PROXY="$NOVA_PROXY"');
    expect(script).not.toContain('colab-playground');
  });

  it('normalizes Windows verbatim \\\\?\\ and WSL UNC paths cleanly in winPathToWsl', () => {
    expect(winPathToWsl('\\\\?\\D:\\云端\\data\\out.tar')).toBe('/mnt/d/云端/data/out.tar');
    expect(winPathToWsl('C:\\Users\\demo\\a.txt')).toBe('/mnt/c/Users/demo/a.txt');
    expect(winPathToWsl('\\\\wsl.localhost\\Ubuntu-24.04\\home\\wzc\\test.py')).toBe('/home/wzc/test.py');
    expect(winPathToWsl('\\\\wsl$\\Ubuntu\\tmp\\demo')).toBe('/tmp/demo');
    expect(winPathToWsl('/mnt/d/already/posix')).toBe('/mnt/d/already/posix');
  });

  it('filters Docker Desktop utility distros and classifies non-retryable allocation errors', () => {
    expect(filterUsableWslDistros(['Ubuntu-24.04', 'docker-desktop', 'docker-desktop-data', 'Ubuntu'])).toEqual([
      'Ubuntu-24.04',
      'Ubuntu',
    ]);
    expect(isNonRetryableAllocationError('TooManyAssignmentsError: too many active sessions')).toBe(true);
    expect(isNonRetryableAllocationError('HTTP 401 Unauthorized: RefreshError')).toBe(true);
    expect(isNonRetryableAllocationError('HTTP 503 Service Unavailable')).toBe(false);
  });

  it('parses Windows proxy strings and decodes split/prefixed WslProxyBridge binary frames', () => {
    expect(parseWindowsProxyServer('127.0.0.1:7890')).toBe('http://127.0.0.1:7890');
    expect(parseWindowsProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891')).toBe('http://127.0.0.1:7891');
    expect(parseWindowsProxyServer('socks=127.0.0.1:1080')).toBe('socks5h://127.0.0.1:1080');

    const ep = parseProxyEndpoint('127.0.0.1:7890');
    expect(ep).toMatchObject({ scheme: 'http', host: '127.0.0.1', port: 7890, isLocalhost: true });
    expect(parseProxyEndpoint('http://192.168.1.10:8080')?.isLocalhost).toBe(false);

    const decoder = new BridgeFrameDecoder();
    const wire = Buffer.concat([
      Buffer.from('noise-before-magic'),
      BRIDGE_MAGIC,
      encodeBridgeFrame(FRAME_READY, 41235),
      encodeBridgeFrame(FRAME_DATA, 7, Buffer.from('hello-colab')),
    ]);
    // Feed in awkward 3-byte chunks to prove incremental reassembly
    const decoded = [];
    for (let i = 0; i < wire.length; i += 3) {
      decoded.push(...decoder.push(wire.subarray(i, i + 3)));
    }
    expect(decoded).toHaveLength(2);
    expect(decoded[0]).toMatchObject({ type: FRAME_READY, connId: 41235 });
    expect(decoded[1]?.type).toBe(FRAME_DATA);
    expect(decoded[1]?.connId).toBe(7);
    expect(decoded[1]?.payload.toString('utf8')).toBe('hello-colab');
  });

  it('keeps valid Python syntax in updateWatchdogConfig and avoids backup overwrite in patch_colab_cli.py', () => {
    const execSrc = fs.readFileSync(path.resolve(__dirname, '../src/execRunner.ts'), 'utf8');
    // Ensure the broken indentation paste never returns
    expect(execSrc).not.toMatch(/except Exception:\r?\n\s+try:\r?\n\s+with open/);
    const patchSrc = fs.readFileSync(path.resolve(__dirname, '../scripts/patch_colab_cli.py'), 'utf8');
    expect(patchSrc).toContain('on_disk_has_marker = MARKER in src');
    expect(patchSrc).toContain('if not on_disk_has_marker:');
  });

  it('enforces strict SlotLock mutual exclusion (zero microtask overlap) and unblocks readers on writer timeout', async () => {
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
    // Newly arriving reader right when r1 finishes must NEVER overlap with woken writer w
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

    // Writer timeout must call drain() so readers queued behind it proceed immediately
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
