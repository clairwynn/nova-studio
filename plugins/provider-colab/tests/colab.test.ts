import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SlotLock } from '../src/accountStore.js';
import { evaluateSessionCostGuard } from '../src/costGuard.js';
import { ColabLedgerStore, DEFAULT_COLAB_SETTINGS, hardwareRateKey, type ManagedSessionRecord } from '../src/ledger.js';
import { buildColabNewArgs, diffNewEndpoints, validateSessionName } from '../src/provisioner.js';
import { buildSshTunnelScript, validateTunnelPorts } from '../src/tunnelManager.js';
import {
  attributeSessionRates,
  extractRegionFromProxyHost,
  PUBLISHED_RATES_CU_PER_HOUR,
} from '../src/usageTracker.js';
import { isCliVersionSupported } from '../src/wslHost.js';
import { buildColabCmdSnippet, buildRemoteSha256VerifyCmd, formatDriveMountError, shellQuote } from '../src/wslTransport.js';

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

    const snippet = buildColabCmdSnippet('nova-l4-1', 'a1234567890');
    expect(snippet).toContain('nova-studio/accounts/a1234567890/sessions.json');
    expect(snippet).not.toContain('colab-playground');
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

  it('attributes CU burn rates across sessions and extracts GCP region from proxy host', () => {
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

  it('validates provisioning args (--high-mem guard, TPU flags) and orphan endpoint diffs', () => {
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
    expect(buildColabNewArgs({ sessionName: 's3', hardware: 'V6E1' })).toEqual(['new', '-s', 's3', '--tpu', 'v6e1']);

    const diff = diffNewEndpoints(
      [{ endpoint: 'ep-1', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null }],
      [
        { endpoint: 'ep-1', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null },
        { endpoint: 'ep-orphan', accelerator: 'L4', variant: 'GPU', shape: 'STD', proxyHost: null },
      ],
    );
    expect(diff.map((d) => d.endpoint)).toEqual(['ep-orphan']);
  });

  it('blocks reserved Colab port 8080 and embeds nova_proxy_guard + FD-3 orphan killer in OpenSSH tunnels', () => {
    expect(validateTunnelPorts(8188, 8080).ok).toBe(false);
    expect(validateTunnelPorts(8188, 8188).ok).toBe(true);

    const script = buildSshTunnelScript({
      sessionName: 'nova-l4-1',
      accountId: 'a1',
      localPort: 8188,
      remotePort: 8188,
      proxyGuardWslPath: '/mnt/d/nova/scripts/nova_proxy_guard.py',
    });
    expect(script).toContain('-F /dev/null');
    expect(script).toContain('nova_proxy_guard.py');
    expect(script).toContain('MON_PID=$!');
    expect(script).not.toContain('colab-playground');
  });

  it('serializes SlotLock exclusive writer after active readers', async () => {
    const lock = new SlotLock();
    const order: string[] = [];
    const r = lock.acquireRead(async () => {
      order.push('r-start');
      await new Promise((res) => setTimeout(res, 25));
      order.push('r-end');
    });
    const w = lock.acquireWrite(async () => {
      order.push('w');
    });
    await Promise.all([r, w]);
    expect(order).toEqual(['r-start', 'r-end', 'w']);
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
