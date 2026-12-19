import { describe, expect, it } from 'vitest';
import {
  ColabCtlClient,
  isCanMutateProbeAllowed,
  parseAccountsAndUsage,
  parseExecOperationData,
  parseProvisionProgressEvent,
  parseSessionsAndForwards,
} from '../src/ctlClient.js';
import { computeGrabDynamicTimeoutMs, grabColabRuntime } from '../src/grabber.js';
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

  it('matches real colab-playground Rust ctl JSON shapes for accounts, usage, sessions, tunnels, progress, and exec', () => {
    const { accounts, activeAccount } = parseAccountsAndUsage(
      {
        state: 'ready',
        active: 'acc-2',
        accounts: [
          { id: 'acc-1', email: 'a@example.com' },
          { id: 'acc-2', email: 'b@example.com', tier: 'pro' },
        ],
      },
      {
        accounts: [
          { id: 'acc-1', snapshot: { balance_cu: 12.5 } },
          { id: 'acc-2', snapshot: { balance_cu: 98.4 } },
        ],
      },
    );
    expect(activeAccount?.id).toBe('acc-2');
    expect(accounts[0]?.active).toBe(false);
    expect(accounts[1]?.active).toBe(true);
    expect(accounts[1]?.balanceCu).toBeCloseTo(98.4);

    const { sessions, forwards } = parseSessionsAndForwards(
      {
        runtimes: [
          {
            id: { account: 'acc-2', endpoint: 'm-s-xyz', name: 'nova-l4-a1b2' },
            gpu: 'NVIDIA L4',
            vram_mib: 23034,
            tunnels: [
              {
                id: 't1',
                spec: { account: 'acc-2', session: 'nova-l4-a1b2', local_port: 8188, remote_port: 8188 },
                state: 'open',
              },
            ],
          },
        ],
      },
      accounts,
      activeAccount,
    );
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.name).toBe('nova-l4-a1b2');
    expect(sessions[0]?.gpuName).toBe('NVIDIA L4');
    expect(sessions[0]?.accountId).toBe('acc-2');
    expect(forwards).toEqual([
      { localPort: 8188, remotePort: 8188, sessionName: 'nova-l4-a1b2', url: 'http://127.0.0.1:8188' },
    ]);

    const ev = parseProvisionProgressEvent({ event: 'probed', gpu: 'NVIDIA L4', vram_mib: 23034 });
    expect(ev.event).toBe('probed');
    expect(ev.gpuName).toBe('NVIDIA L4');

    const execOut = parseExecOperationData({ id: 'op-1', state: 'succeeded', output: 'hello', exit_code: 0 }, true);
    expect(execOut).toEqual({ exitCode: 0, stdout: 'hello', stderr: '' });
  });

  it('sends real colab-playground CLI flags (--hardware, --yes, --bash) and never passes --json or ctl forwards', async () => {
    const calls: string[][] = [];
    const ctl = new ColabCtlClient(
      () => 'mock.exe',
      async <T = unknown>(args: string[]) => {
        calls.push(args);
        if (args[0] === 'status') return { ok: true, data: { ready: true } as T };
        if (args[0] === 'accounts') {
          return { ok: true, data: { active: 'acc-1', accounts: [{ id: 'acc-1', email: 'u@test.com' }] } as T };
        }
        if (args[0] === 'usage') return { ok: true, data: { accounts: [{ id: 'acc-1', snapshot: { balance_cu: 50 } }] } as T };
        if (args[0] === 'sessions') {
          const name = calls.find((c) => c[0] === 'start')?.[4] ?? 'nova-l4-test';
          return {
            ok: true,
            data: { runtimes: [{ id: { account: 'acc-1', name }, gpu: 'NVIDIA L4', vram_mib: 23034, tunnels: [] }] } as T,
          };
        }
        if (args[0] === 'refresh') return { ok: true, data: {} as T };
        if (args[0] === 'start') return { ok: true, data: { id: 'op-start-1' } as T };
        if (args[0] === 'operation') {
          return {
            ok: true,
            data: {
              id: args[1],
              state: 'succeeded',
              progress: [{ event: 'probed', gpu: 'NVIDIA L4', vram_mib: 23034 }],
              output: 'ok',
              exit_code: 0,
            } as T,
          };
        }
        if (args[0] === 'exec') return { ok: true, data: { id: 'op-exec-1' } as T };
        return { ok: true, data: {} as T };
      },
    );

    const ov = await ctl.getOverview(true);
    expect(ov.connected).toBe(true);
    expect(ov.canMutate).toBe(true);
    expect(calls.some((c) => c[0] === 'forwards')).toBe(false);
    expect(calls.some((c) => c.includes('--json'))).toBe(false);
    expect(calls.some((c) => c[0] === 'usage')).toBe(true);
    // Dry-run refresh probe must NOT include --yes
    expect(calls.find((c) => c[0] === 'refresh')).toEqual(['refresh']);

    const session = await grabColabRuntime(
      ctl,
      async () => ({ ok: true, summary: 'ok' }),
      { hardware: 'L4', autoRetry: false },
      () => {},
      new AbortController().signal,
    );
    expect(session.gpuName).toBe('NVIDIA L4');
    const startCall = calls.find((c) => c[0] === 'start')!;
    expect(startCall).toContain('--hardware');
    expect(startCall).toContain('--yes');
    expect(startCall).not.toContain('--accelerator');

    const execRes = await ctl.execScriptContent(session.name, 'echo hi');
    expect(execRes.ok).toBe(true);
    expect(execRes.stdout).toBe('ok');
    const execCall = calls.find((c) => c[0] === 'exec')!;
    expect(execCall).toContain('--bash');
    expect(execCall).toContain('--yes');
    expect(execCall).not.toContain('--shell');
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
