import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArchiveArtifactRequest, ArchiveArtifactResult, ComputeProvider, ComputeSession, StelaxisEvent, PluginContext, PluginHttpRequest, PluginHttpResponse, PluginRouteDefinition, RunRecord, StorageCloudProvider } from '@stelaxis/plugin-sdk';
import { executeDeliveryTransaction, retryDeliveryArchive, type RunDeliveryState } from '../src/delivery.js';
import { registerDeliveryRoutes } from '../src/deliveryRoutes.js';
import type { ActiveRunControl, TrainerRunMetrics } from '../src/monitor.js';
import { finishCompletedOrGracefulRun } from '../src/monitorFinish.js';
import { verifySyncedCheckpointFile, type SyncedCheckpointRecord } from '../src/checkpointSync.js';
import { shouldAutoStopAfterFinish } from '../src/policy.js';

const tmpDirs: string[] = [];
const mkTmp = (prefix: string): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d; };
afterEach(() => { while (tmpDirs.length > 0) { const d = tmpDirs.pop(); if (d) fs.rmSync(d, { recursive: true, force: true }); } });

function makeMiniSafetensors(tag: string): Buffer {
  const byteLen = 32;
  const header = Buffer.from(JSON.stringify({ __metadata__: { format: 'pt', tag }, 'lora_unet.weight': { dtype: 'F16', shape: [16], data_offsets: [0, byteLen] } }), 'utf8');
  const lenBuf = Buffer.alloc(8); lenBuf.writeBigUInt64LE(BigInt(header.length), 0);
  const data = Buffer.alloc(byteLen), h = crypto.createHash('sha256').update(tag).digest();
  for (let i = 0; i < byteLen; i += 1) data[i] = h[i % h.length]!;
  return Buffer.concat([lenBuf, header, data]);
}
const sha256Buf = (buf: Buffer): string => crypto.createHash('sha256').update(buf).digest('hex');

interface Harness {
  ctx: PluginContext; runs: Map<string, RunRecord>; events: StelaxisEvent[]; routes: Map<string, PluginRouteDefinition>;
  callRoute: (method: string, routePath: string, params: Record<string, string>, body?: unknown) => Promise<PluginHttpResponse>;
}

function createHarness(opts: { outputRoot: string; storageProvider?: StorageCloudProvider | null; computeProvider?: ComputeProvider | null; hfToken?: string }): Harness {
  const runs = new Map<string, RunRecord>(), events: StelaxisEvent[] = [], routes = new Map<string, PluginRouteDefinition>();
  const ctx = {
    pluginId: 'stelaxis.trainer-studio', dataDir: path.join(opts.outputRoot, '_data'), appDataRoot: opts.outputRoot,
    settings: {
      getAll: () => ({}), get: <T,>(_k: string, fb?: T) => fb as T, set: () => undefined,
      getCore: <T,>(k: string, fb?: T) => (k === 'outputDir' ? opts.outputRoot : k === 'hfToken' ? (opts.hfToken ?? '') : fb) as T,
    },
    registry: {
      getStorageProvider: () => opts.storageProvider ?? null, listStorageProviders: () => (opts.storageProvider ? [opts.storageProvider] : []),
      getComputeProvider: () => opts.computeProvider ?? null, getTrainingEngine: () => null,
    },
    runs: {
      getRun: (id: string) => runs.get(id) ?? null, listRuns: () => Array.from(runs.values()),
      updateRun: (id: string, patch: Partial<RunRecord>) => {
        const cur = runs.get(id); if (!cur) return null;
        const next: RunRecord = { ...cur, ...(patch.status ? { status: patch.status } : {}), ...(patch.metrics ? { metrics: { ...cur.metrics, ...patch.metrics } } : {}), updatedAt: Date.now() };
        runs.set(id, next); return next;
      },
      appendLog: () => ({ id: 1, runId: 'r', seq: 1, level: 'info' as const, message: '', createdAt: Date.now() }),
    },
    events: { emit: (ev: StelaxisEvent) => { events.push(ev); }, on: () => ({ dispose: () => undefined }) },
    registerRoute: (r: PluginRouteDefinition) => { routes.set(`${r.method} ${r.path}`, r); return { dispose: () => undefined }; },
  } as unknown as PluginContext;
  const callRoute = async (method: string, routePath: string, params: Record<string, string>, body?: unknown): Promise<PluginHttpResponse> => {
    const r = routes.get(`${method} ${routePath}`); if (!r) throw new Error(`Route not found: ${method} ${routePath}`);
    const req: PluginHttpRequest = { method, path: routePath, query: {}, params, body, headers: {}, signal: new AbortController().signal };
    return await r.handler(req);
  };
  return { ctx, runs, events, routes, callRoute };
}

function makeInventoryProvider(files: Record<string, Buffer>, extra?: {
  corruptHashFor?: string; driveStdout?: string; inventoryFailure?: 'missing-end' | 'malformed' | 'exec-failed';
}): ComputeProvider {
  const remoteMap = new Map<string, Buffer>();
  const lines = ['STELAXIS_DELIVERY_INVENTORY:BEGIN'];
  for (const [rel, buf] of Object.entries(files)) {
    const remotePath = rel === 'train.log' ? '/remote/run/train.log' : `/remote/out/${rel}`;
    remoteMap.set(remotePath, buf);
    const kind = rel === 'train.log' ? 'log' : rel.endsWith('.png') ? 'sample' : 'weight';
    const reportedSha = extra?.corruptHashFor === rel ? '0'.repeat(64) : sha256Buf(buf);
    if (kind === 'log') lines.push(`STELAXIS_DELIVERY_INVENTORY:LOG:${buf.length}:${reportedSha}:${remotePath}`);
    else lines.push(`STELAXIS_DELIVERY_INVENTORY:FILE:${kind}:${buf.length}:${reportedSha}:${rel}`);
  }
  lines.push('STELAXIS_DELIVERY_INVENTORY:END');
  return {
    id: 'mock.compute',
    displayName: 'Mock',
    release: async () => undefined,
    exec: async (_s: ComputeSession, script: string) => {
      if (script.includes('STELAXIS_DELIVERY_INVENTORY:')) {
        if (extra?.inventoryFailure === 'exec-failed') return { ok: false, exitCode: 1, stdout: '', stderr: 'mock read failure' };
        const output = extra?.inventoryFailure === 'missing-end' ? lines.slice(0, -1)
          : extra?.inventoryFailure === 'malformed' ? [...lines.slice(0, -1), 'STELAXIS_DELIVERY_INVENTORY:FILE:sample:broken', lines.at(-1)]
          : lines;
        return { ok: true, exitCode: 0, stdout: output.join('\n'), stderr: '' };
      }
      if (script.includes('STELAXIS_DRIVE_')) return { ok: true, exitCode: 0, stdout: extra?.driveStdout ?? 'STELAXIS_DRIVE_EMPTY', stderr: '' };
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    },
    downloadFile: async (_s: ComputeSession, remotePath: string, localPath: string) => {
      const buf = remoteMap.get(remotePath);
      if (!buf) throw new Error(`missing remote file: ${remotePath}`);
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, buf);
    },
  } as unknown as ComputeProvider;
}

describe('P15 delivery transaction & routes (delivery.ts + deliveryRoutes.ts)', () => {
  it('commits atomically, preserves checkpoints/, redacts run_manifest.json, and formats loraFiles relative to outputRoot', async () => {
    const root = mkTmp('p35-23-ok-');
    const localOut = path.join(root, 'hero_job__run-ok1');
    fs.mkdirSync(path.join(localOut, 'checkpoints'), { recursive: true });
    fs.mkdirSync(path.join(localOut, '.ckpt-stage'), { recursive: true });
    const ckptBuf = makeMiniSafetensors('ckpt-100');
    fs.writeFileSync(path.join(localOut, 'checkpoints', 'step_100.safetensors'), ckptBuf);
    fs.writeFileSync(path.join(localOut, '.ckpt-stage', 'broken.part'), 'half');
    const finalBuf = makeMiniSafetensors('final-300');
    const provider = makeInventoryProvider({ 'final.safetensors': finalBuf, 'train.log': Buffer.from('step 300/300 loss=0.12\n') });
    const h = createHarness({ outputRoot: root, computeProvider: provider, hfToken: 'hf_SecretRuntimeToken987654' });
    const run: RunRecord = {
      id: 'run-ok1', pluginId: 'stelaxis.trainer-studio', kind: 'train', title: 'hero_job', status: 'finishing',
      providerId: 'mock.compute', engineId: 'stelaxis.engine-headless-lora', session: null, remoteRunDir: '/remote/run', logOffset: 0,
      config: { jobName: 'hero_job', profileId: 'flux', datasetName: 'ds1', hfToken: 'hf_InlineConfigSecret112233', modelUrl: 'https://user:pass999@example.com/m?token=tok_abc123', authHeader: 'Bearer sk-live-secret-9988', seed: 0 },
      metrics: { step: 300, loss: 0.12 }, autoStop: true, startedAt: Date.now() - 1000, updatedAt: Date.now(), finishedAt: null,
    };
    h.runs.set(run.id, run);
    const ctrl: ActiveRunControl = { runId: run.id, abort: new AbortController(), cancelled: false, stopSessionRequested: false };
    const session: ComputeSession = { id: 's1', name: 'gpu-l4', providerId: 'mock.compute', hardware: 'L4', status: 'running', reused: false };
    const res = await executeDeliveryTransaction({ ctx: h.ctx, run, ctrl, provider, session, remoteOutputDir: '/remote/out', localOutputDir: localOut, localOutputRoot: root, useDrive: false });

    expect(res.ok).toBe(true);
    expect(res.deliveryState.deliveryVerified).toBe(true);
    expect(res.deliveryState.archivedAllRequiredTargets).toBe(true);
    expect(res.deliveryState.deliveredEventEmitted).toBe(true);
    expect(res.deliveryState.loraFiles).toEqual(['hero_job__run-ok1/final.safetensors']);
    expect(fs.readFileSync(path.join(localOut, 'checkpoints', 'step_100.safetensors')).equals(ckptBuf)).toBe(true);
    expect(fs.existsSync(path.join(localOut, '.ckpt-stage'))).toBe(false);
    expect(fs.readdirSync(root).some((n) => n.startsWith('.stelaxis-delivery-stage-') || n.startsWith('.stelaxis-archive-stage-'))).toBe(false);
    const manifestRaw = fs.readFileSync(path.join(localOut, 'run_manifest.json'), 'utf8');
    expect(manifestRaw).not.toContain('hf_SecretRuntimeToken987654');
    expect(manifestRaw).not.toContain('hf_InlineConfigSecret112233');
    expect(manifestRaw).not.toContain('pass999');
    expect(manifestRaw).not.toContain('sk-live-secret-9988');
    expect(JSON.parse(manifestRaw)).toMatchObject({ schemaVersion: 2, runId: 'run-ok1', completedSteps: 300, finalLoss: 0.12 });
    const delivered = h.events.filter((e) => e.type === 'train.artifact.delivered');
    expect(delivered).toHaveLength(1);
    expect(shouldAutoStopAfterFinish({ autoStop: true, reused: false, cancelledByUser: false, stopSessionOnCancel: false, hardware: 'L4', deliveryVerified: res.deliveryState.deliveryVerified, archivedAllRequiredTargets: res.deliveryState.archivedAllRequiredTargets })).toBe(true);
  });

  it('P16 drops sensitive inventory paths, verifies ordinary artifacts and redacts transfer failures', async () => {
    const marker = 'LOCAL_PRIVATE_MARKER';
    const root = mkTmp('p16-safe-delivery-');
    const localOut = path.join(root, 'normal');
    const weight = makeMiniSafetensors('safe-final');
    const provider = makeInventoryProvider({
      'train.log': Buffer.from('ordinary training log\n'),
      'final.safetensors': weight,
      'samples/safe.png': Buffer.from('safe sample'),
      ['samples/' + marker + '/sensitive.png']: Buffer.from('excluded sample'),
      [marker + '/sensitive.safetensors']: makeMiniSafetensors('excluded weight'),
    });
    const originalDownload = provider.downloadFile!;
    const download = vi.fn(originalDownload);
    provider.downloadFile = download;
    const run = {
      id: 'deliver-sensitive', title: 'offline delivery', pluginId: 'stelaxis.trainer-studio', status: 'finishing',
      kind: 'train', providerId: provider.id, engineId: null, session: null, remoteRunDir: '/remote/run',
      config: {}, metrics: { step: 1 }, startedAt: 1, updatedAt: 1, finishedAt: null, logOffset: 0, autoStop: false,
    } satisfies RunRecord;
    const session: ComputeSession = { id: 'local', name: 'local', providerId: provider.id, hardware: 'L4', status: 'running' };
    const ctrl: ActiveRunControl = {
      runId: run.id, abort: new AbortController(), cancelled: false, stopSessionRequested: false,
      sampleDedupeSet: new Set(['/remote/out/samples/safe.png', '/remote/out/samples/' + marker + '/sensitive.png']),
    };
    const h = createHarness({ outputRoot: root, computeProvider: provider, hfToken: marker });
    const appendLog = vi.spyOn(h.ctx.runs, 'appendLog');
    h.runs.set(run.id, run);
    const options = {
      ctx: h.ctx, run, ctrl, provider, session, remoteOutputDir: '/remote/out', localOutputRoot: root,
      localOutputDir: localOut, useDrive: false, requireCompleteDelivery: true,
    };
    const result = await executeDeliveryTransaction(options);
    expect(result.deliveryState).toMatchObject({ deliveryVerified: true, archivedAllRequiredTargets: true });
    const manifest = fs.readFileSync(path.join(localOut, 'run_manifest.json'), 'utf8');
    expect(JSON.parse(manifest).artifacts.map((file: { file: string }) => file.file).sort()).toEqual([
      'final.safetensors', 'samples/safe.png', 'train.log',
    ]);
    expect(fs.readFileSync(path.join(localOut, 'final.safetensors'))).toEqual(weight);
    expect(JSON.stringify({ result, manifest, events: h.events, downloads: download.mock.calls })).not.toContain(marker);
    provider.downloadFile = async () => { throw new Error('simulated provider transfer failure ' + marker); };
    const failed = await executeDeliveryTransaction({ ...options, localOutputDir: path.join(root, 'failed') });
    expect(failed).toMatchObject({ ok: false, failureReason: expect.stringContaining('[REDACTED]') });
    expect(JSON.stringify({ failed, persisted: h.runs.get(run.id)?.metrics, logs: appendLog.mock.calls })).not.toContain(marker);
    const logDir = path.join(root, 'sensitive-log');
    const rawLogProvider = makeInventoryProvider({
      'train.log': Buffer.from('training failure ' + marker + '\n'),
      'final.safetensors': weight, 'samples/safe.png': Buffer.from('safe sample'),
    });
    const logFailure = await executeDeliveryTransaction({ ...options, localOutputDir: logDir, provider: rawLogProvider });
    expect(logFailure).toMatchObject({ ok: false, failureReason: expect.stringContaining('原始训练日志含敏感信息') });
    expect(fs.existsSync(logDir)).toBe(false);
    expect(JSON.stringify({ logFailure, persisted: h.runs.get(run.id)?.metrics, logs: appendLog.mock.calls })).not.toContain(marker);
  });

  it('fails closed on last required target failure, skips completed targets on retry, and emits delivered strictly once', async () => {
    const root = mkTmp('p35-23-retry-');
    const localOut = path.join(root, 'retry_job__run-r1');
    const comfyDir = mkTmp('p35-23-comfy-');
    const finalBuf = makeMiniSafetensors('retry-300');
    const provider = makeInventoryProvider({ 'final.safetensors': finalBuf, 'train.log': Buffer.from('training log\n') });
    let failCloud = true;
    const targetCalls = { localOutputDir: 0, comfyLoraDir: 0, cloudDriveSubdir: 0 };
    const storageProvider: StorageCloudProvider = {
      id: 'stelaxis.storage-cloud', displayName: 'Mock Storage',
      ensureAssetsOnSession: async () => ({ ok: true, resolvedPaths: {}, cacheHits: 0, downloadedBytes: 0, elapsedMs: 1 }),
      listCachedModels: async () => [], evictCacheEntry: async () => false, checkSourceAccess: async () => ({ ok: true, detail: 'ok' }),
      archiveArtifacts: async (req: ArchiveArtifactRequest): Promise<ArchiveArtifactResult> => {
        expect(req.targets.localOutputDir).toBeUndefined(); // overlapping localOutputDir MUST NEVER be passed!
        if (req.targets.comfyLoraDir) {
          targetCalls.comfyLoraDir += 1;
          return { ok: true, destinations: [{ target: 'comfyLoraDir', path: path.join(req.targets.comfyLoraDir, 'stelaxis', req.jobName) }] };
        }
        if (req.targets.cloudDriveSubdir) {
          targetCalls.cloudDriveSubdir += 1;
          if (failCloud) return { ok: false, destinations: [], error: 'cloud archive unmounted' };
          return { ok: true, destinations: [{ target: 'cloudDriveSubdir', path: path.join(root, 'cloud', req.jobName) }] };
        }
        return { ok: false, destinations: [], error: 'no target' };
      },
    };
    const h = createHarness({ outputRoot: root, storageProvider, computeProvider: provider });
    registerDeliveryRoutes(h.ctx, { getLocalOutputRoot: () => root });
    const run: RunRecord = {
      id: 'run-r1', pluginId: 'stelaxis.trainer-studio', kind: 'train', title: 'retry_job', status: 'finishing',
      providerId: 'mock.compute', engineId: 'stelaxis.engine-headless-lora', session: null, remoteRunDir: '/remote/run', logOffset: 0,
      config: { jobName: 'retry_job', localOutputDir: localOut, archiveTargets: { localOutputDir: localOut, comfyLoraDir: comfyDir, cloudDriveSubdir: 'train/out' } },
      metrics: { step: 300 }, autoStop: true, startedAt: Date.now() - 1000, updatedAt: Date.now(), finishedAt: null,
    };
    h.runs.set(run.id, run);
    const ctrl: ActiveRunControl = { runId: run.id, abort: new AbortController(), cancelled: false, stopSessionRequested: false };
    const session: ComputeSession = { id: 's2', name: 'gpu-l4', providerId: 'mock.compute', hardware: 'L4', status: 'running', reused: false };
    const tx = await executeDeliveryTransaction({ ctx: h.ctx, run, ctrl, provider, session, remoteOutputDir: '/remote/out', localOutputDir: localOut, localOutputRoot: root, useDrive: false });

    expect(tx.ok).toBe(false);
    expect(tx.deliveryState.deliveryVerified).toBe(true);
    expect(tx.deliveryState.archivedAllRequiredTargets).toBe(false);
    expect(tx.deliveryState.completedTargets).toEqual(['local', 'comfy_lora']);
    expect(tx.deliveryState.failedTargets.map((f) => f.target)).toEqual(['cloud_drive']);
    expect(tx.deliveryState.retryable).toBe(true);
    expect(h.events.filter((e) => e.type === 'train.artifact.delivered')).toHaveLength(0);
    expect(shouldAutoStopAfterFinish({ autoStop: true, reused: false, cancelledByUser: false, stopSessionOnCancel: false, hardware: 'L4', deliveryVerified: tx.deliveryState.deliveryVerified, archivedAllRequiredTargets: tx.deliveryState.archivedAllRequiredTargets })).toBe(false);
    h.ctx.runs.updateRun(run.id, { status: 'failed' });

    // Retry while cloud still fails -> comfy_lora NOT called again!
    const failRetry = await h.callRoute('POST', '/runs/:id/retry-delivery', { id: run.id });
    expect(failRetry.status).toBe(502);
    expect(targetCalls.comfyLoraDir).toBe(1);
    expect(targetCalls.cloudDriveSubdir).toBe(2);
    expect(h.events.filter((e) => e.type === 'train.artifact.delivered')).toHaveLength(0);

    // Fix cloud and run TWO concurrent retries -> cloud runs once, comfy still 1, delivered emitted strictly ONCE!
    failCloud = false;
    const [r1, r2] = await Promise.all([
      h.callRoute('POST', '/runs/:id/retry-delivery', { id: run.id }),
      h.callRoute('POST', '/runs/:id/retry-delivery', { id: run.id }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const b1 = r1.body as { ok: boolean; alreadyDelivered: boolean; retriedTargets: string[]; deliveryState: RunDeliveryState; run: RunRecord };
    const b2 = r2.body as { ok: boolean; alreadyDelivered: boolean; retriedTargets: string[] };
    expect(b1.ok).toBe(true);
    expect(b1.alreadyDelivered).toBe(false);
    expect(b1.retriedTargets).toEqual(['cloud_drive']);
    expect(b1.deliveryState.archivedAllRequiredTargets).toBe(true);
    expect(b1.deliveryState.deliveredEventEmitted).toBe(true);
    expect(b1.run.status).toBe('completed');
    expect(b2.ok).toBe(true);
    expect(b2.alreadyDelivered).toBe(true);
    expect(b2.retriedTargets).toEqual([]);
    expect(targetCalls.comfyLoraDir).toBe(1);
    expect(targetCalls.cloudDriveSubdir).toBe(3);
    expect(h.events.filter((e) => e.type === 'train.artifact.delivered')).toHaveLength(1);

    // Third retry -> 0 writes, 0 extra events
    const r3 = await retryDeliveryArchive({ ctx: h.ctx, runId: run.id });
    expect(r3).toMatchObject({ ok: true, status: 200, alreadyDelivered: true, retriedTargets: [] });
    expect(targetCalls.cloudDriveSubdir).toBe(3);
    expect(h.events.filter((e) => e.type === 'train.artifact.delivered')).toHaveLength(1);
  });

  it('blocks delivery on hash mismatch / Drive flush fail and degrades cleanly when storage-cloud is absent', async () => {
    const root = mkTmp('p35-23-deg-');
    const badOut = path.join(root, 'bad__run-b1');
    const badProv = makeInventoryProvider({ 'final.safetensors': makeMiniSafetensors('bad-1'), 'train.log': Buffer.from('training log\n') }, { corruptHashFor: 'final.safetensors' });
    const h = createHarness({ outputRoot: root, storageProvider: null, computeProvider: badProv });
    const runBad: RunRecord = {
      id: 'run-b1', pluginId: 'stelaxis.trainer-studio', kind: 'train', title: 'bad', status: 'finishing',
      providerId: 'mock.compute', session: null, remoteRunDir: '/remote/run', logOffset: 0, config: { jobName: 'bad' }, metrics: {},
      autoStop: true, startedAt: Date.now(), updatedAt: Date.now(), finishedAt: null,
    };
    h.runs.set(runBad.id, runBad);
    const s: ComputeSession = { id: 's3', name: 'gpu', providerId: 'mock.compute', hardware: 'L4', status: 'running', reused: false };
    const badRes = await executeDeliveryTransaction({
      ctx: h.ctx, run: runBad, ctrl: { runId: runBad.id, abort: new AbortController(), cancelled: false, stopSessionRequested: false },
      provider: badProv, session: s, remoteOutputDir: '/remote/out', localOutputDir: badOut, localOutputRoot: root, useDrive: false,
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.deliveryState.deliveryVerified).toBe(false);
    expect(fs.existsSync(badOut)).toBe(false);
    expect(h.events.filter((e) => e.type === 'train.artifact.delivered')).toHaveLength(0);

    // Drive flush failure -> local verified, remote_drive failed -> NO delivered event, NO auto-stop
    const drvOut = path.join(root, 'drv__run-d1');
    const drvProv = makeInventoryProvider({ 'final.safetensors': makeMiniSafetensors('drv-1'), 'train.log': Buffer.from('training log\n') }, { driveStdout: 'STELAXIS_DRIVE_FLUSH_FAILED:disk full\nSTELAXIS_DRIVE_FLUSH_ABORTED' });
    const runDrv: RunRecord = { ...runBad, id: 'run-d1', title: 'drv', config: { jobName: 'drv', comfyLoraDir: '/unused/when/no/storage', driveOutputDir: '/drive/out' } };
    h.runs.set(runDrv.id, runDrv);
    const drvRes = await executeDeliveryTransaction({
      ctx: h.ctx, run: runDrv, ctrl: { runId: runDrv.id, abort: new AbortController(), cancelled: false, stopSessionRequested: false },
      provider: drvProv, session: s, remoteOutputDir: '/remote/out', localOutputDir: drvOut, localOutputRoot: root, useDrive: true, driveOutputDir: '/drive/out',
    });
    expect(drvRes.ok).toBe(false);
    expect(drvRes.deliveryState.deliveryVerified).toBe(true);
    expect(drvRes.deliveryState.archivedAllRequiredTargets).toBe(false);
    expect(drvRes.deliveryState.requiredTargets).toEqual(['local', 'remote_drive']); // storage-cloud absent -> comfy_lora degraded!
    expect(h.events.filter((e) => e.type === 'train.artifact.delivered')).toHaveLength(0);
  });

  it('validates ownership & suppresses OS explorer in POST /runs/:id/open-folder', async () => {
    const root = mkTmp('p35-23-open-');
    const localOut = path.join(root, 'job__run-o1');
    fs.mkdirSync(localOut, { recursive: true });
    let openedCalls = 0;
    const h = createHarness({ outputRoot: root });
    registerDeliveryRoutes(h.ctx, { getLocalOutputRoot: () => root, openFolder: () => { openedCalls += 1; } });
    h.runs.set('run-o1', {
      id: 'run-o1', pluginId: 'stelaxis.trainer-studio', kind: 'train', title: 'job', status: 'completed',
      providerId: 'mock.compute', session: null, logOffset: 0, config: { jobName: 'job' },
      metrics: { localOutputPath: localOut }, autoStop: false, startedAt: Date.now(), updatedAt: Date.now(), finishedAt: Date.now(),
    });
    h.runs.set('run-other', {
      id: 'run-other', pluginId: 'stelaxis.other-plugin', kind: 'train', title: 'other', status: 'completed',
      providerId: 'mock.compute', session: null, logOffset: 0, config: {}, metrics: { localOutputPath: localOut },
      autoStop: false, startedAt: Date.now(), updatedAt: Date.now(), finishedAt: Date.now(),
    });

    expect((await h.callRoute('POST', '/runs/:id/open-folder', { id: '../evil' })).status).toBe(400);
    expect((await h.callRoute('POST', '/runs/:id/open-folder', { id: 'run-other' })).status).toBe(404);
    const okRes = await h.callRoute('POST', '/runs/:id/open-folder', { id: 'run-o1' }, { dryRun: true, path: 'C:\\Windows' });
    expect(okRes.status).toBe(200);
    expect(okRes.body).toMatchObject({ ok: true, runId: 'run-o1', path: fs.realpathSync(localOut), opened: false, mode: 'dry_run' });
    expect(openedCalls).toBe(0);

    const envRes = await h.callRoute('POST', '/runs/:id/open-folder', { id: 'run-o1' });
    expect(envRes.status).toBe(200);
    expect(envRes.body).toMatchObject({ ok: true, runId: 'run-o1', opened: false, mode: 'disabled' });
    expect(openedCalls).toBe(0);

  });
});

describe('0036 production delivery and retry evidence', () => {
  const log = Buffer.from('step 100/100 loss=0.13\n');
  const currentWeight = makeMiniSafetensors('final-100');
  const samplePath = 'samples/step-100.png';
  const sample = Buffer.from('89504e470d0a1a0a', 'hex');

  function scenario(opts: {
    files: Record<string, Buffer>; remoteDrive?: boolean; graceful?: boolean;
    expectedSample?: boolean; inventoryFailure?: 'missing-end' | 'malformed' | 'exec-failed';
    archiveArtifacts?: StorageCloudProvider['archiveArtifacts'];
  }) {
    const root = mkTmp('stelaxis-0036-delivery-');
    const localOut = path.join(root, 'test_job__0036');
    const session: ComputeSession = {
      id: 'test-session', name: 'mock-l4', providerId: 'mock.compute', hardware: 'L4', status: 'running', reused: false,
    };
    const ctrl: ActiveRunControl = {
      runId: '0036', abort: new AbortController(), cancelled: false, stopSessionRequested: false,
      ...(opts.expectedSample ? { sampleDedupeSet: new Set(['/remote/out/' + samplePath]) } : {}),
      ...(opts.graceful ? { gracefulStopRequested: true, gracefulStopOutcome: 'exited_gracefully',
        gracefulStopStep: 100, preGracefulCheckpoints: new Set(['previous-step-100.safetensors']) } : {}),
    };
    const providerOptions: NonNullable<Parameters<typeof makeInventoryProvider>[1]> = {
      inventoryFailure: opts.inventoryFailure, driveStdout: 'STELAXIS_DRIVE_FLUSH_FAILED:mock failure\nSTELAXIS_DRIVE_FLUSH_ABORTED',
    };
    let releaseCount = 0;
    let driveCalls = 0;
    let legacyCalls = 0;
    const futureEffects: { beforeDriveReceipt?: () => void } = {};
    function currentProvider() { return makeInventoryProvider(opts.files, providerOptions); }
    const provider = {
      ...currentProvider(),
      exec: async (...args: Parameters<ComputeProvider['exec']>) => {
        if (args[1].includes('STELAXIS_DRIVE_')) {
          driveCalls += 1;
          futureEffects.beforeDriveReceipt?.();
        }
        return currentProvider().exec(...args);
      },
      downloadFile: (...args: Parameters<ComputeProvider['downloadFile']>) => currentProvider().downloadFile(...args),
      downloadAndExtractDir: async (_session, _dir, dest) => {
        legacyCalls += 1;
        fs.mkdirSync(dest, { recursive: true });
        fs.writeFileSync(path.join(dest, 'final.safetensors'), currentWeight);
        return { downloadedBytes: currentWeight.length, fileCount: 1 };
      },
      release: async () => { releaseCount += 1; },
    } satisfies ComputeProvider;
    const run: RunRecord = {
      id: ctrl.runId, pluginId: 'stelaxis.trainer-studio', kind: 'train', title: 'test_job', status: 'running',
      providerId: provider.id, session, remoteRunDir: '/remote/run', logOffset: 0, autoStop: true,
      config: { steps: 100, localOutputDir: localOut, driveOutputDir: '/remote/drive', seed: 17,
        ...(opts.archiveArtifacts ? { archiveTargets: { storageLocalDir: path.join(root, 'archive') } } : {}),
      },
      metrics: { step: 100 }, startedAt: Date.now(), updatedAt: Date.now(), finishedAt: null,
    };
    const storageProvider = opts.archiveArtifacts ? { archiveArtifacts: opts.archiveArtifacts } as StorageCloudProvider : null;
    const h = createHarness({ outputRoot: root, computeProvider: provider, storageProvider });
    registerDeliveryRoutes(h.ctx, { getLocalOutputRoot: () => root });
    h.runs.set(run.id, run);
    const finish = () => finishCompletedOrGracefulRun({
      ctx: h.ctx, run, ctrl, provider, session, remoteRunDir: '/remote/run', remoteOutputDir: '/remote/out',
      localOutputDir: localOut, localOutputRoot: root, useDrive: Boolean(opts.remoteDrive),
      driveOutputDir: '/remote/drive', requireVerifiedRecovery: true,
    });
    return {
      localOut, run, finish, h, providerOptions, futureEffects, ctrl,
      retry: () => h.callRoute('POST', '/runs/:id/retry-delivery', { id: run.id }),
      deliveredCount: () => h.events.filter((event) => event.type === 'train.artifact.delivered').length,
      counter: () => ({ releaseCount, driveCalls, legacyCalls }),
    };
  }

  it.each([false, true])('finishes only after full local evidence (sample produced: %s)', async (hasSample) => {
    const files = { 'final.safetensors': currentWeight, 'train.log': log, ...(hasSample ? { [samplePath]: sample } : {}) };
    const t = scenario({ files, expectedSample: hasSample });
    await t.finish();
    expect(t.h.runs.get(t.run.id)).toMatchObject({ status: 'completed', metrics: { autoStopped: true } });
    expect(t.deliveredCount()).toBe(1);
    expect(t.counter()).toEqual({ legacyCalls: 0, driveCalls: 0, releaseCount: 1 });
    for (const [name, data] of Object.entries(files)) expect(fs.readFileSync(path.join(t.localOut, name))).toEqual(data);
    const manifest = JSON.parse(fs.readFileSync(path.join(t.localOut, 'run_manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ schemaVersion: 2, runId: t.run.id, config: { steps: 100, seed: 17 } });
    expect(manifest.artifacts).toHaveLength(Object.keys(files).length);
    for (const [file, data] of Object.entries(files)) {
      expect(manifest.artifacts).toContainEqual({ file, bytes: data.length, sha256: sha256Buf(data) });
    }
  });

  it.each(['missing-log', 'missing-sample', 'missing-end', 'malformed', 'exec-failed', 'corrupt-final', 'old-only'] as const)(
    'keeps the card, prior local checkpoint and terminal failure on %s', async (failure) => {
      const files: Record<string, Buffer> = {};
      if (failure !== 'missing-log') files['train.log'] = log;
      if (failure !== 'old-only') files['final.safetensors'] = failure === 'corrupt-final' ? Buffer.from('truncated') : currentWeight;
      if (failure === 'old-only' || failure === 'corrupt-final') files['step-50.safetensors'] = makeMiniSafetensors('old-050');
      const inventoryFailure = failure === 'missing-end' || failure === 'malformed' || failure === 'exec-failed' ? failure : undefined;
      const t = scenario({ files, inventoryFailure, expectedSample: failure === 'missing-sample' });
      const prior = path.join(t.localOut, 'checkpoints', 'step-20.safetensors');
      const priorBytes = makeMiniSafetensors('prior');
      fs.mkdirSync(path.dirname(prior), { recursive: true });
      fs.writeFileSync(prior, priorBytes);
      await t.finish();
      expect(t.h.runs.get(t.run.id)).toMatchObject({ status: 'failed', metrics: { autoStopped: false, deliveryState: { deliveryVerified: false } } });
      expect(t.deliveredCount()).toBe(0);
      expect(t.counter()).toEqual({ legacyCalls: 0, driveCalls: 0, releaseCount: 0 });
      expect(fs.readFileSync(prior)).toEqual(priorBytes);
      expect(fs.existsSync(path.join(t.localOut, 'run_manifest.json'))).toBe(false);
    },
  );

  it.each(['delete', 'replace', 'replace-manifest'] as const)(
    'blocks Drive retry after local %s until original evidence is restored', async (change) => {
      const t = scenario({ files: { 'final.safetensors': currentWeight, 'train.log': log }, remoteDrive: true });
      await t.finish();
      expect(t.h.runs.get(t.run.id)).toMatchObject({ status: 'failed', metrics: {
        deliveryState: { deliveryVerified: true, archivedAllRequiredTargets: false },
      } });
      const name = change === 'replace-manifest' ? 'run_manifest.json' : 'final.safetensors';
      const target = path.join(t.localOut, name);
      const original = fs.readFileSync(target);
      if (change === 'delete') fs.unlinkSync(target);
      else {
        const replacement = Buffer.from(original);
        replacement[replacement.length - 1] = (replacement[replacement.length - 1] ?? 0) ^ 255;
        fs.writeFileSync(target, replacement);
      }
      t.providerOptions.driveStdout = [
        'STELAXIS_DRIVE_VERIFIED:' + sha256Buf(currentWeight) + ':' + currentWeight.length + ':final.safetensors',
        'STELAXIS_DRIVE_SYNCED',
      ].join('\n');
      expect((await t.retry()).status).toBe(409);
      expect((t.h.runs.get(t.run.id)?.metrics as TrainerRunMetrics | undefined)?.deliveryState).toMatchObject({ deliveryVerified: false, archivedAllRequiredTargets: false });
      expect(t.counter()).toEqual({ legacyCalls: 0, driveCalls: 1, releaseCount: 0 });
      expect(t.deliveredCount()).toBe(0);

      fs.writeFileSync(target, original);
      expect((await t.retry()).status).toBe(200);
      expect((await t.retry()).body).toMatchObject({ alreadyDelivered: true });
      expect(t.counter()).toEqual({ legacyCalls: 0, driveCalls: 2, releaseCount: 0 });
      expect(t.deliveredCount()).toBe(1);
    },
  );

  it('sends only frozen artifacts to storage and preserves prior local checkpoints', async () => {
    const copied: string[] = [];
    let archiveStage: string | undefined;
    const t = scenario({
      files: { 'final.safetensors': currentWeight, 'train.log': log },
      archiveArtifacts: async (req) => {
        archiveStage = req.localArtifactDir;
        copied.push(...fs.readdirSync(req.localArtifactDir));
        return { ok: true, destinations: [{ target: 'localOutputDir', path: 'mock://archive' }] };
      },
    });
    const prior = path.join(t.localOut, 'checkpoints', 'step-20.safetensors');
    fs.mkdirSync(path.dirname(prior), { recursive: true });
    fs.writeFileSync(prior, makeMiniSafetensors('previous'));
    await t.finish();
    expect(t.h.runs.get(t.run.id)?.status).toBe('completed');
    expect(t.deliveredCount()).toBe(1);
    expect(fs.existsSync(prior)).toBe(true);
    expect(copied.sort()).toEqual(['final.safetensors', 'run_manifest.json', 'train.log']);
    expect(archiveStage).not.toBe(t.localOut);
    expect(fs.existsSync(archiveStage!)).toBe(false);
  });

  it('does not archive or release when live local weights change during the awaited Drive operation', async () => {
    let archiveCalls = 0;
    const t = scenario({
      files: { 'final.safetensors': currentWeight, 'train.log': log }, remoteDrive: true,
      archiveArtifacts: async () => {
        archiveCalls += 1;
        return { ok: true, destinations: [{ target: 'localOutputDir', path: 'mock://archive' }] };
      },
    });
    t.providerOptions.driveStdout = 'STELAXIS_DRIVE_VERIFIED:' + sha256Buf(currentWeight)
      + ':' + currentWeight.length + ':final.safetensors\nSTELAXIS_DRIVE_SYNCED';
    t.futureEffects.beforeDriveReceipt = () => {
      const different = Buffer.from(currentWeight);
      different[different.length - 1] = (different[different.length - 1] ?? 0) ^ 255;
      fs.writeFileSync(path.join(t.localOut, 'final.safetensors'), different);
    };
    await t.finish();
    expect(archiveCalls).toBe(0);
    expect(t.counter()).toEqual({ legacyCalls: 0, driveCalls: 1, releaseCount: 0 });
    expect(t.deliveredCount()).toBe(0);
    expect(t.h.runs.get(t.run.id)).toMatchObject({
      status: 'failed', metrics: { autoStopped: false, deliveryState: { deliveryVerified: false, archivedAllRequiredTargets: false } },
    });
  });

  it('does not publish successful delivery after an abort during external storage', async () => {
    const t = scenario({
      files: { 'final.safetensors': currentWeight, 'train.log': log },
      archiveArtifacts: async () => {
        t.ctrl.abort.abort();
        return { ok: true, destinations: [{ target: 'localOutputDir', path: 'mock://archive' }] };
      },
    });
    await t.finish();
    expect(t.deliveredCount()).toBe(0);
    expect(t.counter().releaseCount).toBe(0);
    expect((t.h.runs.get(t.run.id)?.metrics as TrainerRunMetrics | undefined)?.deliveryState).toMatchObject({
      deliveryVerified: false, archivedAllRequiredTargets: false,
    });
  });

  it('keeps the early stop step and pre-stop exclusions through failed retries and emits once after repair', async () => {
    const files: Record<string, Buffer> = { 'step-50.safetensors': makeMiniSafetensors('step-50'), 'train.log': log };
    const t = scenario({ files, graceful: true });
    await t.finish();
    expect(t.h.runs.get(t.run.id)).toMatchObject({ status: 'failed', metrics: { deliveryState: { deliveryVerified: false } } });
    t.h.ctx.runs.updateRun(t.run.id, { metrics: { step: 50 } });
    files['previous-step-100.safetensors'] = makeMiniSafetensors('pre-stop');
    expect((await t.retry()).status).toBe(502);
    expect(t.deliveredCount()).toBe(0);
    expect(t.counter().releaseCount).toBe(0);

    files['final-step-100.safetensors'] = currentWeight;
    expect((await t.retry()).status).toBe(200);
    expect((await t.retry()).body).toMatchObject({ alreadyDelivered: true });
    expect(t.deliveredCount()).toBe(1);
    expect(t.counter().releaseCount).toBe(0);
    expect(fs.readFileSync(path.join(t.localOut, 'final-step-100.safetensors'))).toEqual(currentWeight);
    expect(fs.existsSync(path.join(t.localOut, 'step-50.safetensors'))).toBe(false);
    expect(fs.existsSync(path.join(t.localOut, 'previous-step-100.safetensors'))).toBe(false);
  });

  describe('0037 checkpoint tree publication', () => {
    const previousWeight = makeMiniSafetensors('prior-020');
    const priorRel = 'checkpoints/nested/step-20.safetensors';
    const finalRel = 'checkpoints/nested/final-step-100.safetensors';

    function addPrior(t: ReturnType<typeof scenario>, rel = priorRel): SyncedCheckpointRecord {
      const localPath = path.join(t.localOut, rel);
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, previousWeight);
      const record: SyncedCheckpointRecord = {
        runId: t.run.id, localPath, remotePath: '/remote/out/' + rel, step: 20,
        fileName: path.basename(localPath), bytes: previousWeight.length, sha256: sha256Buf(previousWeight),
        syncedAt: Date.now(), verified: true,
      };
      t.h.ctx.runs.updateRun(t.run.id, {
        metrics: { lastSyncedCheckpoint: record, latestCheckpointPath: localPath } as TrainerRunMetrics,
      });
      return record;
    }

    async function expectPrior(t: ReturnType<typeof scenario>, prior: SyncedCheckpointRecord): Promise<void> {
      expect((t.h.runs.get(t.run.id)?.metrics as TrainerRunMetrics).lastSyncedCheckpoint).toEqual(prior);
      expect(fs.readFileSync(prior.localPath)).toEqual(previousWeight);
      expect(await verifySyncedCheckpointFile(prior)).toMatchObject({
        ok: true, bytes: previousWeight.length, sha256: prior.sha256,
      });
    }

    function expectBlocked(t: ReturnType<typeof scenario>): void {
      expect(t.h.runs.get(t.run.id)).toMatchObject({
        status: 'failed',
        metrics: {
          autoStopped: false, failureKind: 'delivery_failed',
          deliveryState: { deliveryVerified: false, archivedAllRequiredTargets: false, retryable: true },
        },
      });
      expect(t.deliveredCount()).toBe(0);
      expect(t.counter().releaseCount).toBe(0);
      expect(fs.existsSync(path.join(t.localOut, 'run_manifest.json'))).toBe(false);
    }

    function expectNewManifest(t: ReturnType<typeof scenario>): void {
      const manifest = JSON.parse(fs.readFileSync(path.join(t.localOut, 'run_manifest.json'), 'utf8'));
      expect(manifest.artifacts).toHaveLength(2);
      expect(manifest.artifacts).toContainEqual({ file: finalRel, bytes: currentWeight.length, sha256: sha256Buf(currentWeight) });
      expect(manifest.artifacts).toContainEqual({ file: 'train.log', bytes: log.length, sha256: sha256Buf(log) });
    }

    it.each([false, true])('preserves bound nested checkpoints and archives only new files (graceful: %s)', async (graceful) => {
      let archived: { hasPrior: boolean; newHash: string } | undefined;
      const t = scenario({
        files: { [finalRel]: currentWeight, 'train.log': log },
        graceful,
        archiveArtifacts: async (req) => {
          archived = {
            hasPrior: fs.existsSync(path.join(req.localArtifactDir, priorRel)),
            newHash: sha256Buf(fs.readFileSync(path.join(req.localArtifactDir, finalRel))),
          };
          return { ok: true, destinations: [{ target: 'localOutputDir', path: 'mock://archive' }] };
        },
      });
      const prior = addPrior(t);
      const other = path.join(t.localOut, 'checkpoints', 'separate', 'step-10.safetensors');
      fs.mkdirSync(path.dirname(other), { recursive: true });
      fs.writeFileSync(other, previousWeight);

      await t.finish();

      expect(t.h.runs.get(t.run.id)).toMatchObject({ status: 'completed', metrics: { autoStopped: true } });
      await expectPrior(t, prior);
      expect(fs.readFileSync(other)).toEqual(previousWeight);
      expect(fs.readFileSync(path.join(t.localOut, finalRel))).toEqual(currentWeight);
      expectNewManifest(t);
      expect(archived).toEqual({ hasPrior: false, newHash: sha256Buf(currentWeight) });
      expect(t.h.events.filter((event) => event.type === 'train.artifact.delivered')).toEqual([
        expect.objectContaining({ loraFiles: [path.basename(t.localOut) + '/' + finalRel] }),
      ]);
      expect(t.counter().releaseCount).toBe(1);
    });

    it.each(['changed-bytes', 'case-alias', 'directory', 'junction'] as const)(
      'blocks and preserves local evidence on a checkpoint collision or unsafe entry (%s)', async (kind) => {
        const remoteRel = kind === 'case-alias' ? 'CHECKPOINTS/NESTED/STEP-100.safetensors' : 'checkpoints/nested/step-100.safetensors';
        const t = scenario({ files: { [remoteRel]: currentWeight, 'train.log': log } });
        const oldRel = 'checkpoints/nested/step-100.safetensors';
        const prior = addPrior(t, kind === 'changed-bytes' || kind === 'case-alias' ? oldRel : priorRel);
        const occupied = path.join(t.localOut, oldRel);
        if (kind === 'directory') {
          fs.mkdirSync(occupied);
          fs.writeFileSync(path.join(occupied, 'keep.txt'), 'original child');
        }
        const linkTarget = path.join(path.dirname(t.localOut), 'link-target');
        if (kind === 'junction') {
          fs.mkdirSync(linkTarget);
          fs.writeFileSync(path.join(linkTarget, 'keep.txt'), 'original linked child');
          fs.symlinkSync(linkTarget, occupied, 'junction');
        }

        await t.finish();

        expectBlocked(t);
        await expectPrior(t, prior);
        if (kind === 'changed-bytes') expect(previousWeight.length).toBe(currentWeight.length);
        if (kind === 'directory') expect(fs.readFileSync(path.join(occupied, 'keep.txt'), 'utf8')).toBe('original child');
        if (kind === 'junction') {
          expect(fs.lstatSync(occupied).isSymbolicLink()).toBe(true);
          expect(fs.realpathSync(occupied)).toBe(fs.realpathSync(linkTarget));
          expect(fs.readFileSync(path.join(linkTarget, 'keep.txt'), 'utf8')).toBe('original linked child');
        }
      },
    );

    it.each(['copy', 'exchange'] as const)(
      'keeps the original checkpoint through a %s error and successfully retries the early-stop delivery', async (phase) => {
        const files = { [finalRel]: currentWeight, 'train.log': log };
        const t = scenario({ files, graceful: true });
        const prior = addPrior(t);
        const copy = fs.promises.copyFile;
        const rename = fs.promises.rename;
        let injected = false;
        const error = Object.assign(new Error('simulated local disk failure'), { code: 'EIO' });
        const copySpy = vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode) => {
          if (phase === 'copy' && String(from) === prior.localPath) { injected = true; throw error; }
          return copy(from, to, mode);
        });
        const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
          if (phase === 'exchange' && String(to) === t.localOut && path.basename(String(from)).startsWith('.stelaxis-delivery-stage-')) {
            injected = true;
            throw error;
          }
          return rename(from, to);
        });
        try { await t.finish(); }
        finally { copySpy.mockRestore(); renameSpy.mockRestore(); }

        expect(injected).toBe(true);
        expectBlocked(t);
        await expectPrior(t, prior);
        expect((await t.retry()).status).toBe(200);
        expect((await t.retry()).body).toMatchObject({ alreadyDelivered: true });
        await expectPrior(t, prior);
        expectNewManifest(t);
        expect(t.h.runs.get(t.run.id)?.status).toBe('completed');
        expect(t.deliveredCount()).toBe(1);
        expect(t.counter().releaseCount).toBe(0);
      },
    );

    it('retains a verified backup and blocks repeated publication when installation and rollback both fail', async () => {
      const t = scenario({ files: { [finalRel]: currentWeight, 'train.log': log } });
      const prior = addPrior(t);
      const rename = fs.promises.rename;
      let attemptedInstall = false;
      let attemptedRollback = false;
      const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        const source = String(from);
        if (String(to) === t.localOut) {
          if (path.basename(source).startsWith('.stelaxis-delivery-stage-')) {
            attemptedInstall = true;
            throw Object.assign(new Error('simulated install failure'), { code: 'EIO' });
          }
          if (path.basename(source) === 'original' && path.basename(path.dirname(source)).startsWith('.stelaxis-delivery-swap-')) {
            attemptedRollback = true;
            throw Object.assign(new Error('simulated rollback failure'), { code: 'EACCES' });
          }
        }
        return rename(from, to);
      });
      try { await t.finish(); }
      finally { spy.mockRestore(); }

      expect(attemptedInstall && attemptedRollback).toBe(true);
      expectBlocked(t);
      expect(fs.existsSync(prior.localPath)).toBe(false);
      const parent = path.dirname(t.localOut);
      const swaps = fs.readdirSync(parent).filter((name) => name.startsWith('.stelaxis-delivery-swap-'));
      expect(swaps).toHaveLength(1);
      const swap = path.join(parent, swaps[0]!);
      const backup = path.join(swap, 'original');
      const backupFile = path.join(backup, priorRel);
      expect(sha256Buf(fs.readFileSync(backupFile))).toBe(prior.sha256);
      expect((t.h.runs.get(t.run.id)?.metrics as TrainerRunMetrics).message).toContain(backup);

      expect((await t.retry()).status).toBe(502);
      expectBlocked(t);
      expect(sha256Buf(fs.readFileSync(backupFile))).toBe(prior.sha256);

      fs.renameSync(backup, t.localOut);
      fs.rmdirSync(swap);
      await expectPrior(t, prior);
      expect((await t.retry()).status).toBe(200);
      await expectPrior(t, prior);
      expectNewManifest(t);
      expect(t.deliveredCount()).toBe(1);
      expect(t.counter().releaseCount).toBe(0);
    });
  });

});
