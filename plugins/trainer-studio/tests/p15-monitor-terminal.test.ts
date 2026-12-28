import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComputeProvider, ComputeSession, ExecResult, StelaxisEvent, PluginContext, RunRecord, TrainingEngine } from '@stelaxis/plugin-sdk';
import { REMOTE_CKPT_META_PREFIX } from '../src/checkpointSync.js';
import { retryDeliveryArchive } from '../src/delivery.js';
import { monitorRemoteAndFinish, type ActiveRunControl, type TrainerRunMetrics } from '../src/monitor.js';

const remoteRunDir = '/content/runs/p36-monitor';
const remoteOutputDir = remoteRunDir + '/output';
const checkpointPath = remoteOutputDir + '/step-100.safetensors';
const makeResult = (stdout: string): ExecResult => ({ ok: true, exitCode: 0, stdout, stderr: '' });
const pollResult = (rc: number | null, chunk = '') => makeResult('STELAXIS_POLL:' + JSON.stringify({
  offset: chunk.length, size: chunk.length, alive: false, rc, chunk,
}));
const tensorHeader = Buffer.from(JSON.stringify({ tensor: { dtype: 'F32', shape: [1], data_offsets: [0, 4] } }));
const headerLength = Buffer.alloc(8);
headerLength.writeBigUInt64LE(BigInt(tensorHeader.length));
const weightBytes = Buffer.concat([headerLength, tensorHeader, Buffer.alloc(4)]);
const weightHash = crypto.createHash('sha256').update(weightBytes).digest('hex');

const tempDirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function createHarness(poll: ExecResult) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p36-mon-'));
  tempDirs.push(root);
  const localOutputDir = path.join(root, 'out');
  const session: ComputeSession = {
    id: 'offline-session', name: 'offline-session', providerId: 'mock.compute', hardware: 'L4', status: 'running', reused: false,
  };
  const run: RunRecord = {
    id: 'p36-monitor', pluginId: 'stelaxis.trainer-studio', providerId: 'mock.compute', title: 'p36 offline', kind: 'train',
    status: 'running', session, autoStop: true, logOffset: 0, startedAt: 0, updatedAt: 0, finishedAt: null,
    config: { supportsResume: true, autoRelayOnDisconnect: true }, metrics: {},
  };
  const events: StelaxisEvent[] = [];
  const restExec = vi.fn();
  const release = vi.fn(async () => {});
  const enqueue = vi.fn(async () => ({ queueId: 'p36-unexpected' }));
  const signalObservers: { downloadSignal?: AbortSignal } = {};
  let startDownload = () => {};
  let continueDownload = () => {};
  const started = new Promise<void>((resolve) => { startDownload = resolve; });
  const downloadGate = new Promise<void>((resolve) => { continueDownload = resolve; });
  const provider = {
    exec: vi.fn(async (_session: ComputeSession, script: string) => {
      if (script.includes('STELAXIS_POLL:')) return poll;
      if (script.includes(REMOTE_CKPT_META_PREFIX)) {
        return makeResult(REMOTE_CKPT_META_PREFIX + JSON.stringify({ exists: true, size: weightBytes.length, sha256: weightHash }));
      }
      restExec(script);
      return { ok: false, exitCode: 1, stdout: '', stderr: '', error: 'Unexpected staging request' };
    }),
    downloadFile: vi.fn(async (_session: ComputeSession, _remote: string, file: string, opts?: { signal?: AbortSignal }) => {
      signalObservers.downloadSignal = opts?.signal;
      startDownload();
      await downloadGate;
      // Deliberately model a provider that ignores abort and writes late.
      fs.writeFileSync(file, weightBytes);
    }),
    extend: async () => ({ ok: true }),
    release,
  } as unknown as ComputeProvider;
  const ctrl: ActiveRunControl = { runId: run.id, cancelled: false, stopSessionRequested: false, abort: new AbortController() };
  const ctx = {
    pluginId: 'stelaxis.trainer-studio', dataDir: root,
    runs: {
      getRun: () => run,
      updateRun: (_id: string, patch: Partial<RunRecord>) => {
        if (patch.status) run.status = patch.status;
        if (patch.metrics) run.metrics = { ...run.metrics, ...patch.metrics };
        return run;
      },
      appendLog: () => {},
    },
    events: { emit: (event: StelaxisEvent) => events.push(event) },
    registry: { getWorkflowPort: () => ({ enqueue }), listStorageProviders: () => [] },
  } as unknown as PluginContext;
  const engine = {
    parseTelemetryLine: (line: string) => line === 'checkpoint' ? { step: 100, checkpointPath } : null,
  } as TrainingEngine;
  const monitor = () => monitorRemoteAndFinish({
    ctx, run, ctrl, provider, engine, session, localOutputDir, remoteRunDir, remoteOutputDir,
    useDrive: false, requireVerifiedRecovery: true, maxPollErrs: 1, pollIntervalMs: 1,
  });
  const retry = () => {
    const trainLog = Buffer.from('training finished at step 100\n');
    const logHash = crypto.createHash('sha256').update(trainLog).digest('hex');
    const inventory = [
      'STELAXIS_DELIVERY_INVENTORY:BEGIN',
      'STELAXIS_DELIVERY_INVENTORY:FILE:weight:' + weightBytes.length + ':' + weightHash + ':step-100.safetensors',
      'STELAXIS_DELIVERY_INVENTORY:LOG:' + trainLog.length + ':' + logHash + ':' + remoteRunDir + '/train.log',
      'STELAXIS_DELIVERY_INVENTORY:END',
    ].join('\n');
    const retryProvider: ComputeProvider = {
      ...provider,
      exec: async () => makeResult(inventory),
      downloadFile: async (_session, remote, local) => {
        fs.writeFileSync(local, remote.endsWith('/train.log') ? trainLog : weightBytes);
      },
    };
    return retryDeliveryArchive({ ctx, runId: run.id, provider: retryProvider, session });
  };
  return { ctrl, run, events, monitor, retry, started, continueDownload, restExec, release, enqueue, signalObservers };
}

describe('P15 production monitor terminal gates', () => {
  it('preserves the session and fences late writes when a checkpoint download exceeds the terminal drain deadline', async () => {
    vi.useFakeTimers();
    const h = createHarness(pollResult(0, 'checkpoint'));
    const completion = h.monitor();
    await h.started;
    await vi.advanceTimersByTimeAsync(30_000);
    await completion;
    h.continueDownload();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.restExec).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
    expect(h.run.status).toBe('failed');
    expect((h.run.metrics as TrainerRunMetrics).failureKind).toBe('delivery_failed');
    expect((h.run.metrics as TrainerRunMetrics).deliveryState?.deliveryVerified).toBe(false);
    expect(h.signalObservers.downloadSignal?.aborted).toBe(true);
    expect(h.events.filter((event) => event.type === 'train.checkpoint.saved' || event.type === 'train.artifact.delivered')).toEqual([]);
    expect((h.run.metrics as TrainerRunMetrics).lastSyncedCheckpoint).toBeUndefined();

    await expect(h.retry()).resolves.toMatchObject({ ok: true, retriedTargets: ['local'] });
    expect(h.run.status).toBe('completed');
    expect(h.events.filter((event) => event.type === 'train.artifact.delivered')).toHaveLength(1);
    expect(h.release).not.toHaveBeenCalled();
  });

  it('blocks relay on explicit runtime loss after a graceful stop has been requested', async () => {
    const h = createHarness({ ok: false, exitCode: null, stdout: '', stderr: '', error: 'runtime disconnected' });
    h.ctrl.gracefulStopRequested = true;
    await expect(h.monitor()).rejects.toThrow();
    expect(h.run.metrics).toMatchObject({ failureKind: 'cancelled', relayEligible: false });
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'exit code 1', result: pollResult(1) },
    { name: 'unclassified malformed poll', result: makeResult('malformed payload') },
    { name: 'transient transport error', result: { ok: false, exitCode: null, stdout: '', stderr: '', error: 'ECONNRESET' } },
  ])('persists a non-relayable failure for $name', async ({ result }) => {
    const h = createHarness(result);
    await expect(h.monitor()).rejects.toThrow();
    expect(h.run.metrics).toMatchObject({ failureKind: 'other', relayEligible: false });
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
  });
});
