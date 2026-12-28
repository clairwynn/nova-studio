import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isActiveRunStatus, isTerminalRunStatus, MAX_LOSS_HISTORY_POINTS,
  type ComputeProvider, type ComputeSession, type Disposable, type ExecOptions, type ExecResult,
  type LossHistoryPoint, type StelaxisEvent, type PluginContext, type RunEventRecord,
  type RunOrchestratorPort, type RunRecord, type ScopedEventBus, type TrainingEngine, type TrainProgressEvent,
} from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { monitorRemoteAndFinish, type ActiveRunControl } from '../src/monitor.js';

interface PersistedState { runs: Record<string, RunRecord>; logs: Record<string, RunEventRecord[]>; nextLogId: number; }
type ExecFn = (session: ComputeSession, script: string, opts?: ExecOptions) => Promise<ExecResult>;
type DownloadFn = () => Promise<{ downloadedBytes: number; fileCount: number }>;

const tmpDirs: string[] = [];
const openClosers: (() => void)[] = [];
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const span = (first: number, last: number): number[] => Array.from({ length: last - first + 1 }, (_, i) => first + i);
const toPairs = (points: readonly LossHistoryPoint[] | undefined): [number, number][] => (points ?? []).map((p) => [p.step, p.loss]);
const makeSession = (reused: boolean): ComputeSession => ({ id: 'sess-1', name: 'gpu-1', providerId: 'mock.compute', hardware: 'L4', status: 'running', reused });
const makeCtrl = (runId: string, cancelled = false, stopSessionRequested = false): ActiveRunControl => ({ runId, abort: new AbortController(), cancelled, stopSessionRequested });
const pollResult = (payload: { alive: boolean; rc: number | null; offset: number; size: number; chunk: string }): ExecResult => ({ ok: true, exitCode: 0, stderr: '', stdout: `STELAXIS_POLL:${JSON.stringify(payload)}` });
const makeTempDir = (prefix: string): string => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(dir); return dir; };
const capLoss = (pts: LossHistoryPoint[]): LossHistoryPoint[] => (pts.length > MAX_LOSS_HISTORY_POINTS ? pts.slice(-MAX_LOSS_HISTORY_POINTS) : pts);

function normalizeLossHistory(raw: unknown): LossHistoryPoint[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: LossHistoryPoint[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { step?: unknown; loss?: unknown; ts?: unknown };
    if (isFiniteNum(rec.step) && isFiniteNum(rec.loss)) out.push(isFiniteNum(rec.ts) ? { step: rec.step, loss: rec.loss, ts: rec.ts } : { step: rec.step, loss: rec.loss });
  }
  return capLoss(out);
}

function mergeMetrics(base: RunRecord['metrics'], patch: RunRecord['metrics']): RunRecord['metrics'] {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(patch)) {
    if (key === 'lossHistory') continue;
    if (val === undefined) delete merged[key];
    else if (typeof val !== 'number' || Number.isFinite(val)) merged[key] = val;
  }
  const next = merged as RunRecord['metrics'];
  if (patch.lossHistory !== undefined) {
    const normalized = normalizeLossHistory(patch.lossHistory);
    if (normalized !== undefined) next.lossHistory = normalized;
  } else if (isFiniteNum(patch.step) && isFiniteNum(patch.loss)) {
    const prev = normalizeLossHistory(base.lossHistory) ?? [];
    const last = prev[prev.length - 1];
    if (!last || last.step !== patch.step || last.loss !== patch.loss) prev.push({ step: patch.step, loss: patch.loss, ts: Date.now() });
    next.lossHistory = capLoss(prev);
  }
  return next;
}

function createEventBusFixture(): ScopedEventBus {
  const listeners = new Map<StelaxisEvent['type'], Set<(event: StelaxisEvent) => void>>();
  return {
    emit: (event) => { for (const fn of listeners.get(event.type) ?? []) fn(event); },
    on<T extends StelaxisEvent['type']>(type: T, handler: (event: Extract<StelaxisEvent, { type: T }>) => void): Disposable {
      const wrapped = (ev: StelaxisEvent) => { if (ev.type === type) handler(ev as Extract<StelaxisEvent, { type: T }>); };
      const set = listeners.get(type) ?? new Set<(event: StelaxisEvent) => void>();
      set.add(wrapped); listeners.set(type, set);
      return { dispose: () => { set.delete(wrapped); } };
    },
  };
}

function createPersistedRunFixture(storePath: string) {
  const events = createEventBusFixture();
  const updateCounts = new Map<string, number>();
  const runUpdatedCounts = new Map<string, number>();
  let [totalUpdateCalls, totalRunUpdatedEvents] = [0, 0];
  events.on('run.updated', (ev) => { totalRunUpdatedEvents += 1; runUpdatedCounts.set(ev.run.id, (runUpdatedCounts.get(ev.run.id) ?? 0) + 1); });
  const logsPath = `${storePath}.logs.jsonl`;
  const state: PersistedState = fs.existsSync(storePath) ? (JSON.parse(fs.readFileSync(storePath, 'utf8')) as PersistedState) : { runs: {}, logs: {}, nextLogId: 1 };
  if (fs.existsSync(logsPath)) {
    for (const line of fs.readFileSync(logsPath, 'utf8').split('\n')) {
      if (!line) continue;
      const entry = JSON.parse(line) as RunEventRecord;
      (state.logs[entry.runId] ??= []).push(entry);
      if (entry.id >= state.nextLogId) state.nextLogId = entry.id + 1;
    }
  }
  let logFd: number | null = null;
  const ensureDir = (): void => { fs.mkdirSync(path.dirname(storePath), { recursive: true }); };
  const saveRuns = (): void => { ensureDir(); fs.writeFileSync(storePath, JSON.stringify({ runs: state.runs, logs: {}, nextLogId: state.nextLogId }), 'utf8'); };
  const close = (): void => { if (logFd !== null) { fs.closeSync(logFd); logFd = null; } };
  openClosers.push(close);
  const clone = <T>(v: T): T => structuredClone(v);

  const runs: RunOrchestratorPort = {
    createRun(input) {
      const now = Date.now();
      const lh = input.metrics?.lossHistory !== undefined ? normalizeLossHistory(input.metrics.lossHistory) : undefined;
      const record: RunRecord = { ...clone(input), logOffset: 0, config: clone(input.config ?? {}), metrics: { ...clone(input.metrics), ...(lh !== undefined ? { lossHistory: lh } : {}) }, startedAt: now, updatedAt: now, finishedAt: null };
      state.runs[record.id] = record; state.logs[record.id] = []; saveRuns();
      events.emit({ type: 'run.updated', run: clone(record) });
      return clone(record);
    },
    getRun: (id) => { const row = state.runs[id]; return row ? clone(row) : null; },
    listRuns(filter) {
      const limit = Math.min(Math.max(Math.round(isFiniteNum(filter?.limit) ? filter.limit : 50), 1), 200);
      return Object.values(state.runs).filter((r) => (!filter?.kind || r.kind === filter.kind) && (!filter?.pluginId || r.pluginId === filter.pluginId)).sort((a, b) => b.startedAt - a.startedAt).slice(0, limit).map(clone);
    },
    updateRun(id, patch) {
      totalUpdateCalls += 1; updateCounts.set(id, (updateCounts.get(id) ?? 0) + 1);
      const existing = state.runs[id];
      if (!existing) return null;
      const now = Date.now();
      const requested = patch.status ?? existing.status;
      const blocked = isTerminalRunStatus(existing.status) && isActiveRunStatus(requested) && patch.finishedAt !== null;
      const nextStatus = blocked ? existing.status : requested;
      const updated: RunRecord = {
        ...existing, status: nextStatus, updatedAt: now,
        session: patch.session !== undefined ? clone(patch.session) : existing.session,
        remoteRunDir: patch.remoteRunDir !== undefined ? patch.remoteRunDir : existing.remoteRunDir,
        logOffset: patch.logOffset !== undefined ? patch.logOffset : existing.logOffset,
        config: patch.config ? { ...existing.config, ...clone(patch.config) } : existing.config,
        metrics: !blocked && patch.metrics ? mergeMetrics(existing.metrics, clone(patch.metrics)) : existing.metrics,
        finishedAt: patch.finishedAt !== undefined ? patch.finishedAt : (!isActiveRunStatus(nextStatus) && existing.finishedAt === null ? now : existing.finishedAt),
      };
      state.runs[id] = updated; saveRuns();
      events.emit({ type: 'run.updated', run: clone(updated) });
      return clone(updated);
    },
    appendLog(runId, level, message, metric) {
      const now = Date.now();
      if (!state.runs[runId]) return { id: 0, runId, seq: 0, level, message, step: metric?.step ?? null, loss: metric?.loss ?? null, createdAt: now };
      const list = (state.logs[runId] ??= []);
      const entry: RunEventRecord = { id: state.nextLogId++, runId, seq: (list[list.length - 1]?.seq ?? 0) + 1, level, message, step: metric?.step ?? null, loss: metric?.loss ?? null, createdAt: now };
      list.push(entry);
      if (logFd === null) { ensureDir(); logFd = fs.openSync(logsPath, 'a'); }
      fs.writeSync(logFd, `${JSON.stringify(entry)}\n`, null, 'utf8');
      events.emit({ type: 'run.log', runId, entry: clone(entry) });
      return clone(entry);
    },
    listLogs(runId, opts) {
      const sinceSeq = Math.max(0, Math.round(isFiniteNum(opts?.sinceSeq) ? opts.sinceSeq : 0));
      const limit = Math.min(Math.max(Math.round(isFiniteNum(opts?.limit) ? opts.limit : 300), 1), 2000);
      const filtered = (state.logs[runId] ?? []).filter((e) => e.seq > sinceSeq);
      return (opts?.tail ? filtered.slice(-limit) : filtered.slice(0, limit)).map(clone);
    },
    acquireGlobalGrabLock: () => ({ dispose: () => undefined }),
    registerReattachHandler: () => ({ dispose: () => undefined }),
  };

  return {
    runs, events, close, ctx: { runs, events } as unknown as PluginContext,
    countUpdateCalls: (runId?: string) => (runId === undefined ? totalUpdateCalls : updateCounts.get(runId) ?? 0),
    countRunUpdatedEvents: (runId?: string) => (runId === undefined ? totalRunUpdatedEvents : runUpdatedCounts.get(runId) ?? 0),
  };
}

function parseStubProgressLine(line: string): TrainProgressEvent | null {
  const lossMatch = line.match(/loss[:=]\s*([0-9]+(?:\.[0-9]+)?(?:e[-+]?\d+)?)/i);
  const stepMatch = /\bstep\b/i.test(line) ? line.match(/(\d+)\s*\/\s*(\d+)/) : null;
  if (!stepMatch && !lossMatch) return null;
  const [step, totalSteps, loss] = [stepMatch ? Number(stepMatch[1]) : undefined, stepMatch ? Number(stepMatch[2]) : undefined, lossMatch ? Number(lossMatch[1]) : undefined];
  return { step: isFiniteNum(step) ? step : undefined, totalSteps: isFiniteNum(totalSteps) && totalSteps > 0 ? totalSteps : undefined, loss: isFiniteNum(loss) ? loss : undefined };
}

const stubEngine = { parseLogLine: parseStubProgressLine } as unknown as TrainingEngine;
const makeProvider = (exec: ExecFn, overrides?: { release?: () => Promise<void>; downloadAndExtractDir?: DownloadFn }): ComputeProvider => ({ extend: async () => ({ ok: true }), release: overrides?.release ?? (async () => undefined), exec, downloadAndExtractDir: overrides?.downloadAndExtractDir } as unknown as ComputeProvider);
const makeRun = (runs: RunOrchestratorPort, id: string, autoStop = false): RunRecord => runs.createRun({ id, pluginId: 'stelaxis.trainer-studio', kind: 'train', title: `Monitor ${id}`, status: 'running', providerId: 'mock.compute', engineId: 'mock.engine', session: makeSession(false), remoteRunDir: `/mock/${id}`, config: {}, metrics: {}, autoStop });
const invokeMonitor = (ctx: PluginContext, run: RunRecord, ctrl: ActiveRunControl, provider: ComputeProvider, dir: string, reused: boolean): Promise<void> => monitorRemoteAndFinish({ ctx, run, ctrl, provider, engine: stubEngine, session: makeSession(reused), remoteRunDir: `/mock/${run.id}`, remoteOutputDir: `/mock/${run.id}/out`, useDrive: false, localOutputDir: path.join(dir, `${run.id}-out`), pollIntervalMs: 1 });

async function runPollCase(id: string, chunks: readonly string[]) {
  const dir = makeTempDir('stelaxis-p02-mon-');
  const store = createPersistedRunFixture(path.join(dir, `${id}.json`));
  const run = makeRun(store.runs, id, false);
  const [startUpdates, startEvents] = [store.countUpdateCalls(id), store.countRunUpdatedEvents(id)];
  let [index, offset] = [0, 0];
  const totalSize = chunks.reduce((sum, c) => sum + Buffer.byteLength(c, 'utf8'), 0);
  const provider = makeProvider(async () => {
    const chunk = chunks[index++];
    if (chunk === undefined) throw new Error('unexpected mock poll');
    offset += Buffer.byteLength(chunk, 'utf8');
    return pollResult({ alive: false, rc: 1, offset, size: totalSize, chunk });
  });
  await expect(invokeMonitor(store.ctx, run, makeCtrl(id), provider, dir, true)).rejects.toThrow('退出码 1');
  return { record: store.runs.getRun(id), logs: store.runs.listLogs(id, { limit: 500 }), counts: { updateRunCalls: store.countUpdateCalls(id) - startUpdates, runUpdatedEvents: store.countRunUpdatedEvents(id) - startEvents } };
}

const listCodeFiles = (root: string): string[] => fs.readdirSync(root, { withFileTypes: true }).flatMap((e) => {
  const full = path.join(root, e.name);
  return e.isDirectory() ? listCodeFiles(full) : (/\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(e.name) ? [full] : []);
});
const collectImportSpecifiers = (source: string): string[] => [
  ...Array.from(source.matchAll(/\bfrom\s+['"`]([^'"`]+)['"`]/g), (m) => m[1] ?? ''),
  ...Array.from(source.matchAll(/(?:^|[\r\n;]|\*\/)[ \t]*import\s+['"`]([^'"`]+)['"`]/g), (m) => m[1] ?? ''),
  ...Array.from(source.matchAll(/\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g), (m) => m[1] ?? ''),
  ...Array.from(source.matchAll(/\brequire\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g), (m) => m[1] ?? ''),
];

afterEach(() => { while (openClosers.length > 0) openClosers.pop()?.(); while (tmpDirs.length > 0) { const dir = tmpDirs.pop(); if (dir) fs.rmSync(dir, { recursive: true, force: true }); } });

describe('P02 monitorRemoteAndFinish paired lossHistory, reopen, and safety guards', () => {
  it('records only paired (step, loss) on partial trailing line while keeping all raw logs', async () => {
    const { record, logs, counts } = await runPollCase('partial', ['step 10/100 loss=0.31\nstep 11/100']);
    expect(toPairs(record?.metrics.lossHistory)).toEqual([[10, 0.31]]);
    expect([record?.metrics.step, record?.metrics.totalSteps, record?.metrics.loss]).toEqual([11, 100, 0.31]);
    expect([logs.map((l) => l.message), counts]).toEqual([['step 10/100 loss=0.31', 'step 11/100'], { updateRunCalls: 1, runUpdatedEvents: 1 }]);
  });

  it('records paired multi-line progress accurately', async () => {
    const { record, logs } = await runPollCase('pair', ['step 10/100 loss=0.31\nstep 11/100 loss=0.28']);
    expect([toPairs(record?.metrics.lossHistory), logs.map((l) => l.message)]).toEqual([[[10, 0.31], [11, 0.28]], ['step 10/100 loss=0.31', 'step 11/100 loss=0.28']]);
  });

  it('never cross-pairs step-only and loss-only split lines within one poll or across polls', async () => {
    const single = await runPollCase('split-same', ['step 10/100\nloss=0.31']);
    expect([single.record?.metrics.step, single.record?.metrics.loss, toPairs(single.record?.metrics.lossHistory), single.logs.map((l) => l.message)]).toEqual([10, 0.31, [], ['step 10/100', 'loss=0.31']]);
    const across = await runPollCase('split-cross', ['step 10/100\n', 'loss=0.31\n']);
    expect([across.record?.metrics.step, across.record?.metrics.loss, toPairs(across.record?.metrics.lossHistory)]).toEqual([10, 0.31, []]);
    expect([across.logs.map((l) => l.message), across.counts]).toEqual([['step 10/100', 'loss=0.31'], { updateRunCalls: 2, runUpdatedEvents: 2 }]);
  });

  it('caps 230-line single batch and 115+115 split at latest 200 (31..230) with 1 updateRun/run.updated per poll', async () => {
    const expected = span(31, 230).map((i): [number, number] => [i, 0.101]);
    const batch = await runPollCase('batch-230', [span(1, 230).map((i) => `step ${i}/300 loss=0.101`).join('\n')]);
    expect([toPairs(batch.record?.metrics.lossHistory), batch.logs.length, batch.counts]).toEqual([expected, 230, { updateRunCalls: 1, runUpdatedEvents: 1 }]);
    const split = await runPollCase('split-115-115', [`${span(1, 115).map((i) => `step ${i}/300 loss=0.101`).join('\n')}\n`, `${span(116, 230).map((i) => `step ${i}/300 loss=0.101`).join('\n')}\n`]);
    expect([toPairs(split.record?.metrics.lossHistory), split.logs.length, split.counts]).toEqual([expected, 230, { updateRunCalls: 2, runUpdatedEvents: 2 }]);
  });

  it('persists 1..150 points across store reopen and resumes 151..230 into 31..230 window', async () => {
    const dir = makeTempDir('stelaxis-p02-reopen-');
    const storePath = path.join(dir, 'reopen.json');
    const chunk1 = `${span(1, 150).map((i) => `step ${i}/300 loss=0.101`).join('\n')}\n`;
    const chunk2 = `${span(151, 230).map((i) => `step ${i}/300 loss=0.101`).join('\n')}\n`;
    const [len1, len2] = [Buffer.byteLength(chunk1, 'utf8'), Buffer.byteLength(chunk2, 'utf8')];
    const store1 = createPersistedRunFixture(storePath);
    const run1 = makeRun(store1.runs, 'reopen-run', false);
    const [baseUpdates1, baseEvents1] = [store1.countUpdateCalls('reopen-run'), store1.countRunUpdatedEvents('reopen-run')];
    const ctrl1 = makeCtrl('reopen-run');
    store1.events.on('run.updated', (ev) => { if (ev.run.id === 'reopen-run') { ctrl1.pluginDisposing = true; ctrl1.abort.abort(); } });
    await invokeMonitor(store1.ctx, run1, ctrl1, makeProvider(async () => pollResult({ alive: true, rc: null, offset: len1, size: len1, chunk: chunk1 })), dir, true);
    expect([store1.countUpdateCalls('reopen-run') - baseUpdates1, store1.countRunUpdatedEvents('reopen-run') - baseEvents1]).toEqual([1, 1]);
    store1.close();

    const store2 = createPersistedRunFixture(storePath);
    const resumedRun = store2.runs.getRun('reopen-run');
    expect([resumedRun?.status, resumedRun?.logOffset, toPairs(resumedRun?.metrics.lossHistory)]).toEqual(['running', len1, span(1, 150).map((i): [number, number] => [i, 0.101])]);
    let seenPollScript = '';
    const provider2 = makeProvider(async (_s, script) => { seenPollScript = script; return pollResult({ alive: false, rc: 1, offset: len1 + len2, size: len1 + len2, chunk: chunk2 }); });
    await expect(invokeMonitor(store2.ctx, resumedRun!, makeCtrl('reopen-run'), provider2, dir, true)).rejects.toThrow('退出码 1');
    expect([seenPollScript.includes(`off = ${len1}`), store2.countUpdateCalls('reopen-run'), store2.countRunUpdatedEvents('reopen-run')]).toEqual([true, 1, 1]);
    store2.close();

    const store3 = createPersistedRunFixture(storePath);
    expect([toPairs(store3.runs.getRun('reopen-run')?.metrics.lossHistory), store3.runs.listLogs('reopen-run', { limit: 500 }).length]).toEqual([span(31, 230).map((i): [number, number] => [i, 0.101]), 230]);
    store3.close();
  });

  it('keeps cancel ignoreCancel=true, auto-stop guard, and zero core/cross-plugin imports across src and tests', async () => {
    const dir = makeTempDir('stelaxis-p02-guards-');
    const store = createPersistedRunFixture(path.join(dir, 'guards.json'));
    const execCalls: { script: string; opts?: ExecOptions }[] = [];
    let cancelReleases = 0;
    const cancelProvider = makeProvider(async (_s, script, opts) => { execCalls.push({ script, opts }); return { ok: true, exitCode: 0, stdout: '', stderr: '' }; }, { release: async () => { cancelReleases += 1; } });
    await invokeMonitor(store.ctx, makeRun(store.runs, 'guard-cancel', true), makeCtrl('guard-cancel', true, false), cancelProvider, dir, false);
    expect(execCalls.some((c) => c.script.includes('kill -TERM') && c.opts?.ignoreCancel === true)).toBe(true);
    expect([cancelReleases, store.runs.getRun('guard-cancel')?.status, store.runs.getRun('guard-cancel')?.metrics.autoStopped]).toEqual([0, 'stopped', false]);

    const runFinish = async (id: string, downloadAndExtractDir: DownloadFn) => {
      let releases = 0;
      const p = makeProvider(async () => pollResult({ alive: false, rc: 0, offset: 19, size: 19, chunk: 'step 1/1 loss=0.25\n' }), { release: async () => { releases += 1; }, downloadAndExtractDir });
      await invokeMonitor(store.ctx, makeRun(store.runs, id, true), makeCtrl(id), p, dir, false);
      return { releases, run: store.runs.getRun(id) };
    };
    const okFinish = await runFinish('guard-ok', async () => ({ downloadedBytes: 4096, fileCount: 2 }));
    expect([okFinish.releases, okFinish.run?.status, okFinish.run?.metrics.autoStopped, toPairs(okFinish.run?.metrics.lossHistory)]).toEqual([1, 'completed', true, [[1, 0.25]]]);
    const emptyFinish = await runFinish('guard-empty', async () => ({ downloadedBytes: 10240, fileCount: 0 }));
    expect([emptyFinish.releases, emptyFinish.run?.status, emptyFinish.run?.metrics.autoStopped]).toEqual([0, 'completed', false]);
    const failedFinish = await runFinish('guard-fail', async () => { throw new Error('network reset'); });
    expect([failedFinish.releases, failedFinish.run?.status, failedFinish.run?.metrics.autoStopped]).toEqual([0, 'completed', false]);

    const pluginRoot = path.resolve(decodeURIComponent(new URL('..', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'));
    const scannedFiles = [...listCodeFiles(path.join(pluginRoot, 'src')), ...listCodeFiles(path.join(pluginRoot, 'tests'))];
    expect(scannedFiles.length).toBeGreaterThan(0);
    let monitorSpecCount = 0;
    for (const filePath of scannedFiles) {
      const specs = collectImportSpecifiers(fs.readFileSync(filePath, 'utf8'));
      if (path.basename(filePath) === 'monitor.ts') monitorSpecCount = specs.length;
      for (const spec of specs) {
        const norm = spec.replace(/\\/g, '/');
        expect(norm === '@stelaxis/core' || norm.startsWith('@stelaxis/core/'), `${filePath}: ${spec}`).toBe(false);
        expect(norm.includes('packages/core') || norm.includes('plugins/'), `${filePath}: ${spec}`).toBe(false);
        expect(norm.startsWith('@stelaxis/plugin-') && norm !== '@stelaxis/plugin-sdk' && !norm.startsWith('@stelaxis/plugin-sdk/'), `${filePath}: ${spec}`).toBe(false);
        if (norm.startsWith('.')) expect(path.resolve(path.dirname(filePath), spec).startsWith(`${pluginRoot}${path.sep}`), `${filePath}: ${spec}`).toBe(true);
        if (path.basename(filePath) === 'monitor.ts') expect(norm === '@stelaxis/plugin-sdk' || norm.startsWith('node:') || /^\.\/[^/]+\.js$/.test(norm)).toBe(true);
      }
    }
    expect(monitorSpecCount).toBeGreaterThan(0);
  });
});
