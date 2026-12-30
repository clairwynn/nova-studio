import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventBus, StelaxisDatabase, RunOrchestrator } from '@stelaxis/core';
import type { ComputeProvider, ComputeSession, StelaxisEvent, PluginContext, TrainingEngine } from '@stelaxis/plugin-sdk';
import { expect, it } from 'vitest';
import { analyzeTrainingDiagnostic } from '../../../plugins/training-engine/tests/compatibility/headless/src/diagnostics.js';
import { parseHeadlessTelemetryLine } from '../../../plugins/training-engine/tests/compatibility/headless/src/telemetryParser.js';
import { monitorRemoteAndFinish, type ActiveRunControl } from '../../../plugins/trainer-studio/src/monitor.js';

it('P16 keeps credential-bearing artifact paths and transfer failures out of SQLite and SSE events', async () => {
  const marker = 'LOCAL_PRIVATE_MARKER';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p16-artifact-redaction-'));
  const dbPath = path.join(dir, 'runs.db');
  const db = new StelaxisDatabase(dbPath);
  let dbOpen = true;
  try {
    const events: StelaxisEvent[] = [];
    const bus = new EventBus();
    bus.subscribeAll((event) => events.push(event));
    const runs = new RunOrchestrator(db, bus);
    const engine = { parseTelemetryLine: parseHeadlessTelemetryLine, analyzeTrainingDiagnostic } as unknown as TrainingEngine;
    const session: ComputeSession = { id: 'local', name: 'local', providerId: 'test', hardware: 'L4', status: 'running' };
    const run = runs.createRun({
      id: 'p16-artifacts', title: 'offline artifacts', status: 'running', kind: 'train',
      pluginId: 'stelaxis.trainer-studio', engineId: 'test-engine', providerId: 'test',
      session, remoteRunDir: '/run', config: {}, metrics: {}, autoStop: false,
    });
    const ctrl: ActiveRunControl = { runId: run.id, abort: new AbortController(), cancelled: false, stopSessionRequested: false };
    const ctx = {
      pluginId: run.pluginId, dataDir: dir, runs, events: bus,
      settings: { getCore: (key: string, fallback: unknown) => key === 'hfToken' ? marker : fallback },
      registry: { getWorkflowPort: () => null },
    } as unknown as PluginContext;
    const weight = Buffer.alloc(1024, 10);
    weight.writeBigUInt64LE(72n);
    weight.write(JSON.stringify({ w: { dtype: 'U8', shape: [944], data_offsets: [0, 944] } }).padEnd(72, ' '), 8);
    const hash = crypto.createHash('sha256').update(weight).digest('hex');
    const downloads: string[] = [];
    const commands: string[] = [];
    let polls = 0;
    const chunk = [
      'step=10 loss=0.5',
      'saved image /run/output/' + marker + '/sample.png',
      'saving checkpoint /run/output/' + marker + '/step-10.safetensors',
      'saved image /run/output/samples/failure.png',
      'saved image /run/output/samples/ok.png',
      'saving checkpoint /run/output/step-10.safetensors',
      'saving checkpoint /run/output/failure.safetensors',
    ].join('\n');
    const provider = {
      extend: async () => ({ ok: true }),
      exec: async (_session: ComputeSession, command: string) => {
        if (command.includes('STELAXIS_POLL:')) {
          const pollIndex = polls++;
          if (pollIndex === 0) {
            return { ok: true, exitCode: 0, stderr: '', stdout: 'STELAXIS_POLL:' + JSON.stringify({
              alive: true, rc: null, chunk, offset: Buffer.byteLength(chunk), size: Buffer.byteLength(chunk),
            }) };
          }
          const failureLogs = runs.listLogs(run.id, { tail: true, limit: 50 })
            .filter((log) => log.message.includes('simulated read failure')).length;
          const synced = Boolean(runs.getRun(run.id)?.metrics.lastSyncedCheckpoint);
          if (downloads.length < 4 || failureLogs < 2 || !synced) {
            if (pollIndex < 200) {
              return { ok: true, exitCode: 0, stderr: '', stdout: 'STELAXIS_POLL:' + JSON.stringify({
                alive: true, rc: null, chunk: '', offset: Buffer.byteLength(chunk), size: Buffer.byteLength(chunk),
              }) };
            }
          }
          ctrl.pluginDisposing = true;
          return { ok: false, exitCode: 1, stdout: '', stderr: '' };
        }
        commands.push(command);
        return { ok: true, exitCode: 0, stderr: '', stdout: 'STELAXIS_CKPT_META:' + JSON.stringify({ exists: true, size: weight.length, sha256: hash }) };
      },
      downloadFile: async (_session: ComputeSession, remote: string, local: string) => {
        downloads.push(remote);
        if (remote.includes('failure')) throw new Error('simulated read failure ' + marker);
        fs.writeFileSync(local, remote.endsWith('.png') ? Buffer.from('sample') : weight);
      },
    } as unknown as ComputeProvider;
    await monitorRemoteAndFinish({
      ctx, run, ctrl, engine, provider, session, remoteRunDir: '/run', remoteOutputDir: '/run/output', useDrive: false,
      localOutputDir: path.join(dir, 'output'), pollIntervalMs: 20, requireVerifiedRecovery: true,
    });

    expect(downloads.sort()).toEqual([
      '/run/output/failure.safetensors', '/run/output/samples/failure.png',
      '/run/output/samples/ok.png', '/run/output/step-10.safetensors',
    ]);
    expect(commands.join('\n')).not.toContain(marker);
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(['run.updated', 'run.log', 'train.sample.ready', 'train.checkpoint.saved']));
    expect(JSON.stringify(events)).not.toContain(marker);
    db.close();
    dbOpen = false;
    const reopened = new StelaxisDatabase(dbPath);
    try {
      const reader = new RunOrchestrator(reopened, new EventBus());
      const persisted = reader.getRun(run.id)!;
      const persistedLogs = reader.listLogs(run.id, { tail: true, limit: 50 }).map((log) => log.message);
      expect(persisted.metrics).toMatchObject({
        observedSamplePaths: ['/run/output/samples/failure.png', '/run/output/samples/ok.png'],
        samples: [{ remotePath: '/run/output/samples/ok.png' }],
        lastSyncedCheckpoint: { remotePath: '/run/output/step-10.safetensors', verified: true, sha256: hash },
      });
      expect(JSON.stringify({ persisted, persistedLogs })).not.toContain(marker);
      expect(persistedLogs.filter((line) => line.includes('simulated read failure'))).toHaveLength(2);
      expect(persistedLogs.filter((line) => line.includes('simulated read failure')).every((line) => line.includes('[REDACTED]'))).toBe(true);
    } finally { reopened.close(); }
  } finally {
    if (dbOpen) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});