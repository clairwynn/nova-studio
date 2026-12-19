import { describe, expect, it } from 'vitest';
import { isCanMutateProbeAllowed } from '../src/ctlClient.js';
import { computeGrabDynamicTimeoutMs } from '../src/grabber.js';
import { buildRemoteSha256VerifyCmd, formatDriveMountError, shellQuote } from '../src/wslTransport.js';

describe('provider-colab core invariants', () => {
  it('caps queued grab timeout cleanly at 34 minutes (2,040,000 ms)', () => {
    const tEarly = computeGrabDynamicTimeoutMs({
      elapsedMs: 300_000,
      idleMs: 10_000,
      hasAllocated: false,
      allocatedAtElapsedMs: null,
      seenCapacityQueue: true,
      lastStage: 'waiting_for_capacity',
    });
    expect(tEarly).toBe(600_000);

    const tLate = computeGrabDynamicTimeoutMs({
      elapsedMs: 1_900_000,
      idleMs: 10_000,
      hasAllocated: false,
      allocatedAtElapsedMs: null,
      seenCapacityQueue: true,
      lastStage: 'waiting_for_capacity',
    });
    expect(tLate).toBe(2_040_000);

    // Must not exceed 34m even after 40 minutes
    const tOver = computeGrabDynamicTimeoutMs({
      elapsedMs: 2_400_000,
      idleMs: 5_000,
      hasAllocated: false,
      allocatedAtElapsedMs: null,
      seenCapacityQueue: true,
      lastStage: 'waiting_for_capacity',
    });
    expect(tOver).toBe(2_040_000);
  });

  it('grants full 10-minute window measured from allocation moment', () => {
    const tAlloc = computeGrabDynamicTimeoutMs({
      elapsedMs: 1_100_000,
      idleMs: 15_000,
      hasAllocated: true,
      allocatedAtElapsedMs: 1_000_000,
      seenCapacityQueue: true,
      lastStage: 'allocated',
    });
    expect(tAlloc).toBe(1_600_000);
  });

  it('rejects timeout/connection_failed in canMutate probe instead of false-positive true', () => {
    expect(isCanMutateProbeAllowed({ ok: true })).toBe(true);
    expect(isCanMutateProbeAllowed({ ok: false, error: { code: 'already_refreshing', message: '' } })).toBe(true);
    expect(isCanMutateProbeAllowed({ ok: false, error: { code: 'timeout', message: '' } })).toBe(false);
    expect(isCanMutateProbeAllowed({ ok: false, error: { code: 'connection_failed', message: '' } })).toBe(false);
  });

  it('prevents shell command injection for $ and backticks in SHA-256 verification', () => {
    const cmd = buildRemoteSha256VerifyCmd('a'.repeat(64), '/content/loras/$(whoami)_`id`_$HOME.safetensors');
    expect(cmd).toContain("printf '%s  %s\\n'");
    expect(cmd).toContain(shellQuote('/content/loras/$(whoami)_`id`_$HOME.safetensors'));
    expect(cmd).not.toContain('echo "');
  });

  it('strips ANSI escape codes and shows account guidance on Drive HTTP 400', () => {
    const msg = formatDriveMountError('\x1b[31mHTTP 400 credential propagation failed\x1b[0m', 'user@example.com');
    expect(msg).not.toContain('\x1b[');
    expect(msg).toContain('user@example.com');
  });
});
