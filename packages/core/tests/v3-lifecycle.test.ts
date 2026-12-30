import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComputeSession, RunRecord } from '@stelaxis/plugin-sdk';
import { EventBus, LegacyRunReadOnlyError, RunOrchestrator, StelaxisDatabase } from '../src/index.js';

const session: ComputeSession = {
  id: 'synthetic-session', name: 'shared', providerId: 'mock.provider', hardware: 'G4', reused: true, status: 'running',
};
function fixture(id: string): Parameters<RunOrchestrator['createRun']>[0] {
  return { id, pluginId: 'ext.test', kind: 'train', title: 'fixture', status: 'running', providerId: 'mock.provider',
    config: {}, metrics: {}, session, autoStop: false };
}
describe('recoverable pause and exclusive local session binding', () => {
  let store: StelaxisDatabase;
  let runs: RunOrchestrator;
  beforeEach(() => {
    store = new StelaxisDatabase(':memory:');
    runs = new RunOrchestrator(store, new EventBus());
  });
  afterEach(() => store.close());

  it('pauses without finishing, discards stale finish data, and never reattaches a paused run', async () => {
    runs.createRun(fixture('a'));
    const paused = runs.updateRun('a', { status: 'paused', finishedAt: 10, metrics: { step: 123, loss: 0.05 } });
    expect(paused).toMatchObject({ status: 'paused', finishedAt: null, metrics: { step: 123 } });
    expect(runs.listActiveRunsForPlugin('ext.test')).toEqual([]);
    expect(runs.countActiveRuns()).toBe(0);
    const restarted = new RunOrchestrator(store, new EventBus());
    const reattach = vi.fn(async (_run: RunRecord) => {});
    restarted.registerReattachHandler('ext.test', reattach);
    expect(await restarted.reconcileActiveRuns()).toEqual({ reattached: 0, orphaned: 0, deferred: 0 });
    expect(reattach).not.toHaveBeenCalled();
    expect(restarted.getRun('a')).toMatchObject({ status: 'paused', finishedAt: null });
    expect(restarted.updateRun('a', { status: 'running' })).toMatchObject({ status: 'running', finishedAt: null });
    expect(restarted.countActiveRuns()).toBe(1);
    const done = restarted.updateRun('a', { status: 'completed' });
    expect(done?.finishedAt).toEqual(expect.any(Number));
    expect(restarted.updateRun('a', { status: 'paused', finishedAt: null, metrics: { step: 1 } })).toEqual(done);
    expect(restarted.updateRun('a', { status: 'running', finishedAt: null })?.finishedAt).toBeNull();
  });

  it('rejects competing owners; obsolete disposables cannot unlock even the same owner twice', () => {
    const first = runs.acquireSessionLock(' shared ', 'a', '训练');
    expect(first).not.toBeNull();
    const sibling = new RunOrchestrator(store, new EventBus());
    expect(sibling.acquireSessionLock('shared', 'b', '绘图')).toBeNull();
    expect(runs.acquireSessionLock('shared', 'a', '训练')).toBeNull();
    expect(runs.acquireSessionLock('shared', 'b', '绘图')).toBeNull();
    expect(runs.acquireSessionLock('other', 'b', '绘图')).not.toBeNull();
    const identity = runs.getSessionLockOwner('shared');
    expect(identity).toEqual({ ownerRunId: 'a', label: '训练' });
    Object.assign(identity!, { ownerRunId: 'other' });
    expect(runs.getSessionLockOwner('shared')?.ownerRunId).toBe('a');
    first!.dispose();
    const next = runs.acquireSessionLock('shared', 'a', '恢复');
    expect(next).not.toBeNull();
    first!.dispose();
    expect(runs.getSessionLockOwner('shared')).toEqual({ ownerRunId: 'a', label: '恢复' });
    next!.dispose();
    expect(runs.getSessionLockOwner('shared')).toBeNull();
    expect(runs.getSessionLockOwner('other')?.ownerRunId).toBe('b');
  });

  it('retains a pending launch when its handler is absent, disabled or fails', async () => {
    runs.createRun({ ...fixture('pending'), status: 'uploading', config: { launchPending: true, launchAttempt: 1 } });
    const deferred = { reattached: 0, orphaned: 0, deferred: 1 };
    expect(await runs.reconcileActiveRuns()).toEqual(deferred);
    const handler = vi.fn(async () => { throw new Error('no receipt'); });
    runs.registerReattachHandler('ext.test', handler);
    expect(await runs.reconcileActiveRuns({ isPluginDisabled: () => true })).toEqual(deferred);
    expect(handler).not.toHaveBeenCalled();
    expect(await runs.reconcileActiveRuns()).toEqual(deferred);
    expect(handler).toHaveBeenCalledOnce();
    expect(runs.getRun('pending')).toMatchObject({
      status: 'uploading', session, config: { launchPending: true }, finishedAt: null,
    });
  });

  it('ignores a stale failure after an endpoint or a launch attempt was replaced', async () => {
    runs.createRun(fixture('live'));
    for (const patch of [{ session: { ...session, endpoint: 'other' } }, { config: { launchAttempt: 2 } },
      { config: { launchPending: true } }, { remoteRunDir: '/new' }]) {
      runs.registerReattachHandler('ext.test', async () => {
        runs.updateRun('live', patch);
        throw new Error('old owner');
      });
      expect(await runs.reconcileActiveRuns()).toEqual({ reattached: 0, orphaned: 0, deferred: 0 });
      expect(runs.getRun('live')?.status).toBe('running');
    }
    expect(runs.listLogs('live')).toEqual([]);
  });

  it('checks pause state again before delayed reattachment and when handling stale failures', async () => {
    runs.createRun(fixture('a'));
    const old = vi.fn(async () => {});
    runs.registerReattachHandler('ext.test', old);
    const pending = runs.reconcileActiveRuns();
    runs.updateRun('a', { status: 'paused' });
    expect(await pending).toEqual({ reattached: 0, orphaned: 0, deferred: 0 });
    expect(old).not.toHaveBeenCalled();
    runs.updateRun('a', { status: 'running' });
    runs.registerReattachHandler('ext.test', async () => {
      runs.updateRun('a', { status: 'paused', session: null });
      throw new Error('obsolete reattachment');
    });
    expect(await runs.reconcileActiveRuns()).toEqual({ reattached: 0, orphaned: 0, deferred: 0 });
    expect(runs.getRun('a')).toMatchObject({ status: 'paused', finishedAt: null });
    expect(runs.listLogs('a')).toEqual([]);
  });

  it('does not discard a newly acquired binding on metadata updates before resume', () => {
    runs.createRun(fixture('a'));
    runs.acquireSessionLock('shared', 'a', '训练');
    runs.updateRun('a', { status: 'paused', session: null });
    expect(runs.acquireSessionLock('new', 'a', '恢复')).not.toBeNull();
    runs.updateRun('a', { metrics: { step: 12 } });
    expect(runs.getSessionLockOwner('new')?.ownerRunId).toBe('a');
  });

  it('keeps a still-live paused binding until released and never invokes a provider', () => {
    runs.createRun(fixture('a'));
    const first = runs.acquireSessionLock('shared', 'a', '训练')!;
    runs.updateRun('a', { status: 'paused' });
    expect(runs.acquireSessionLock('shared', 'b', '并行任务')).toBeNull();
    runs.updateRun('a', { session: null });
    expect(runs.getSessionLockOwner('shared')).toBeNull();
    expect(runs.acquireSessionLock('shared', 'b', '绘图')).not.toBeNull();
    first.dispose();
    runs.updateRun('a', { status: 'stopped' });
    expect(runs.getSessionLockOwner('shared')).toEqual({ ownerRunId: 'b', label: '绘图' });
    runs.createRun(fixture('b'));
    runs.updateRun('b', { status: 'failed' });
    expect(runs.getSessionLockOwner('shared')).toBeNull();
    expect(session).toMatchObject({ status: 'running', reused: true, hardware: 'G4' });
  });

  it('cannot recreate an archived run through a plugin, write a log, or take a lock with its identity', () => {
    expect(() => runs.createRun({ ...fixture('new'), legacyReadOnly: true })).toThrow(LegacyRunReadOnlyError);
    expect(() => runs.createRun(fixture('legacy:1'))).toThrow(LegacyRunReadOnlyError);
    expect(() => runs.updateRun('legacy:1', { status: 'running' })).toThrow(LegacyRunReadOnlyError);
    expect(() => runs.appendLog('legacy:1', 'info', 'forbidden')).toThrow(LegacyRunReadOnlyError);
    expect(() => runs.acquireSessionLock('shared', 'legacy:1', '旧版')).toThrow(LegacyRunReadOnlyError);
    expect(() => runs.acquireGlobalGrabLock('legacy:1')).toThrow(LegacyRunReadOnlyError);
    expect(runs.listRuns()).toEqual([]);
    expect(runs.listLogs('legacy:1')).toEqual([]);
  });
});
