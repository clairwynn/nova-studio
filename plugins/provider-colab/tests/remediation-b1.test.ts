import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { classifyAndReconcileAllocFailure } from '../src/pendingReconcile.js';
import { buildWslAllocationScript } from '../src/provisionerOps.js';
import type { AccountStore } from '../src/accountStore.js';

it('migrates a recognized legacy patch and never modifies files during status', () => {
  const fixture = fileURLToPath(new URL('./fixtures/cli_patch_lab.py', import.meta.url));
  const scripts = fileURLToPath(new URL('../scripts', import.meta.url));
  const output = spawnSync('python', ['-I', '-B', fixture, scripts], { encoding: 'utf8', timeout: 15_000 });
  expect(output.status, output.stderr || output.error?.message).toBe(0);
  expect(output.stdout).toContain('synthetic patch round trip passed');
});

it('requires the protected account-bound entry point even for an unbound request', () => {
  const script = buildWslAllocationScript({
    accountId: 'account-1', req: { hardware: 'L4' }, sessionName: 'test', pluginRootDir: '/fixture',
  });
  expect(script).toContain('stelaxis_bound_alloc.py');
  expect(script).toContain('account-1');
  expect(script).toContain('start_new_session=True');
  expect(script).toContain('os.killpg(child.pid, signal.SIGTERM)');
  expect(script).toMatch(/signal\.SIGTERM\)[\s\S]*?time\.sleep\(10\)[\s\S]*?signal\.SIGKILL\)/);
});

it('does not journal exit 77 and journals exit 78 without any destructive reconciliation', async () => {
  const callHelper = vi.fn();
  const onRecordPending = vi.fn();
  const shared = {
    accounts: { callHelper } as unknown as AccountStore,
    distro: 'fixture', accountId: 'account-1', sessionName: 'test',
    before: { ok: true, list: [] }, managedEndpoints: new Set<string>(), hardware: 'G4' as const,
    stdout: '', stderr: 'HTTP 503', graceMs: 0, signal: new AbortController().signal,
    emit: vi.fn(), attempt: 1, maxAttempts: 2, onRecordPending,
  };
  expect(await classifyAndReconcileAllocFailure({ ...shared, exitCode: 77 })).toMatchObject({ suspendedPending: false });
  expect(onRecordPending).not.toHaveBeenCalled();
  expect(await classifyAndReconcileAllocFailure({ ...shared, exitCode: 78 })).toMatchObject({ suspendedPending: true, is503: false });
  expect(onRecordPending).toHaveBeenCalledOnce();
  expect(callHelper).not.toHaveBeenCalled();
});
