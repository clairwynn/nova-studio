import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { EventBus, StelaxisDatabase, RunOrchestrator } from '@stelaxis/core';
import type { ComputeProvider, ComputeSession, ExecOptions, ExecResult, LossHistoryPoint, PluginContext, TrainingEngine } from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { parseHeadlessProgressLine } from '../../../plugins/training-engine/tests/compatibility/headless/src/server.js';
import { monitorRemoteAndFinish, type ActiveRunControl } from '../../../plugins/trainer-studio/src/monitor.js';

interface PollMeta { offset: number; size: number; alive: boolean; partial?: boolean; }
type DownloadFn = () => Promise<{ downloadedBytes: number; fileCount: number }>;

const PYTHON_BIN = process.platform === 'win32' ? 'python' : 'python3';
const CHUNK_SIZE = 65_536;
const TAIL_KEEP_CHARS = 8_192;
const MOCK_ALIVE_PID = 99999;
const POLL_WRAPPER_RE = /^python3 - <<'PY'\n([\s\S]*)\nPY$/;
const trackedDirs: string[] = [];
const trackedDbs: StelaxisDatabase[] = [];

afterEach(() => {
  while (trackedDbs.length > 0) trackedDbs.pop()?.close();
  while (trackedDirs.length > 0) fs.rmSync(trackedDirs.pop()!, { recursive: true, force: true });
});

const span = (a: number, b: number): number[] => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const toPairs = (pts: readonly LossHistoryPoint[] | undefined): [number, number][] => (pts ?? []).map((p) => [p.step, p.loss]);
const stepLoss = (s: number): number => Number((0.5 + s * 0.001).toFixed(3));
const stepLine = (s: number): string => `step ${s}/300 loss=${stepLoss(s).toFixed(3)}`;
const realEngine = { parseLogLine: parseHeadlessProgressLine } as unknown as TrainingEngine;
const makeSession = (reused = true): ComputeSession => ({ id: 'sess-long', name: 'gpu-long', providerId: 'mock.compute', hardware: 'L4', status: 'running', reused });
const makeCtrl = (runId: string): ActiveRunControl => ({ runId, abort: new AbortController(), cancelled: false, stopSessionRequested: false });
const makeTempDir = (prefix: string): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); trackedDirs.push(d); return d; };
const openDb = (dbPath: string): StelaxisDatabase => { const db = new StelaxisDatabase(dbPath); trackedDbs.push(db); return db; };
const closeDb = (db: StelaxisDatabase | null): void => { if (!db) return; const i = trackedDbs.indexOf(db); if (i >= 0) trackedDbs.splice(i, 1); db.close(); };
const cleanupDir = (d: string): void => { const i = trackedDirs.indexOf(d); if (i >= 0) trackedDirs.splice(i, 1); fs.rmSync(d, { recursive: true, force: true }); };

function runEmbeddedPollScript(script: string, cwd: string, alivePid: number | null): string {
  const matched = script.match(POLL_WRAPPER_RE);
  if (!matched?.[1]) throw new Error('Expected monitor.ts python3 heredoc wrapper');
  // Emulate POSIX os.kill(pid, 0) safely on Windows where signal 0 is CTRL_C_EVENT.
  const target = alivePid === null ? -1 : alivePid;
  const prelude = `import os\ndef _k(p, s):\n    if s == 0 and p == ${target}: return None\n    raise ProcessLookupError(p)\nos.kill = _k\n`;
  return execFileSync(PYTHON_BIN, ['-I', '-c', `${prelude}${matched[1]}`], { encoding: 'utf8', cwd, timeout: 10_000 });
}

function parsePollMeta(stdout: string): PollMeta {
  const matched = stdout.match(/STELAXIS_POLL:(\{.*\})/);
  if (!matched?.[1]) throw new Error('Missing STELAXIS_POLL payload');
  return JSON.parse(matched[1]) as PollMeta;
}

function makePythonProvider(
  cwd: string,
  opts: { getAlivePid?: () => number | null; maxPolls?: number; beforePoll?: (poll: number) => void; afterPoll?: (poll: number, meta: PollMeta) => void; downloadAndExtractDir?: DownloadFn } = {},
) {
  let [polls, releases] = [0, 0];
  const partials: (boolean | undefined)[] = [];
  const execCalls: { script: string; opts?: ExecOptions }[] = [];
  const maxPolls = opts.maxPolls ?? 12;
  const provider = {
    extend: async () => ({ ok: true }),
    release: async () => { releases += 1; },
    downloadAndExtractDir: opts.downloadAndExtractDir,
    exec: async (_session: ComputeSession, script: string, execOpts?: ExecOptions): Promise<ExecResult> => {
      execCalls.push({ script, opts: execOpts });
      if (!POLL_WRAPPER_RE.test(script)) return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      polls += 1;
      if (polls > maxPolls) throw new Error(`Exceeded bounded poll limit (${maxPolls})`);
      opts.beforePoll?.(polls);
      const stdout = runEmbeddedPollScript(script, cwd, opts.getAlivePid ? opts.getAlivePid() : null);
      const meta = parsePollMeta(stdout);
      partials.push(meta.partial);
      opts.afterPoll?.(polls, meta);
      return { ok: true, exitCode: 0, stdout, stderr: '' };
    },
  } as unknown as ComputeProvider;
  return { provider, getPolls: () => polls, getReleases: () => releases, partials, execCalls };
}

function openHarness(db: StelaxisDatabase, id: string, autoStop = false, reused = true) {
  const bus = new EventBus();
  const orch = new RunOrchestrator(db, bus);
  const session = makeSession(reused);
  const run = orch.createRun({ id, pluginId: 'stelaxis.trainer-studio', kind: 'train', title: `LongLine ${id}`, status: 'running', providerId: 'mock.compute', engineId: 'stelaxis.engine-headless-lora', session, remoteRunDir: '.', config: {}, metrics: {}, autoStop });
  let runningUpdates = 0;
  bus.on('run.updated', (ev) => { if (ev.run.id === id && ev.run.status === 'running') runningUpdates += 1; });
  return {
    orch, run, getRunningUpdates: () => runningUpdates,
    invoke: (ctrl: ActiveRunControl, provider: ComputeProvider, dir: string, pollIntervalMs = 1): Promise<void> => monitorRemoteAndFinish({
      ctx: { runs: orch, events: bus.createScoped([]) } as unknown as PluginContext, run, ctrl, provider, engine: realEngine, session, remoteRunDir: '.', remoteOutputDir: './out', useDrive: false, localOutputDir: path.join(dir, 'out'), pollIntervalMs,
    }),
  };
}

async function runStaticCase(id: string, payload: string | Buffer, exitCode: 0 | 1) {
  const dir = makeTempDir(`stelaxis-p02-ll-${id}-`);
  const db = openDb(path.join(dir, `${id}.sqlite`));
  try {
    const h = openHarness(db, id);
    fs.writeFileSync(path.join(dir, 'train.log'), payload);
    fs.writeFileSync(path.join(dir, 'train.exit'), String(exitCode), 'utf8');
    const p = makePythonProvider(dir, { maxPolls: 14 });
    const runPromise = h.invoke(makeCtrl(id), p.provider, dir);
    if (exitCode === 1) await expect(runPromise).rejects.toThrow('退出码 1');
    else await expect(runPromise).resolves.toBeUndefined();
    return { record: h.orch.getRun(id), logs: h.orch.listLogs(id, { limit: 2000 }), polls: p.getPolls(), partials: p.partials, runningUpdates: h.getRunningUpdates() };
  } finally { closeDb(db); cleanupDir(dir); }
}

describe('P02 monitorRemoteAndFinish super-long single-line cross-chunk buffering', () => {
  it('reconstructs 65536-split decimal, step, and control single lines without truncation or duplicates', async () => {
    const cases: readonly [string, string, (buf: Buffer) => void][] = [
      ['decimal', 'step 10/100 loss=0.3', (b) => {
        expect(b.subarray(0, CHUNK_SIZE).toString('utf8').endsWith('step 10/100 loss=0.3')).toBe(true);
        expect(b.subarray(CHUNK_SIZE).toString('utf8').startsWith('1\n')).toBe(true);
      }],
      ['step', 'step 10/100', (b) => {
        expect(b.subarray(0, CHUNK_SIZE).toString('utf8').endsWith('step 10/100')).toBe(true);
        expect(b.subarray(CHUNK_SIZE).toString('utf8').startsWith(' loss=0.31\n')).toBe(true);
      }],
      ['control', '', (b) => {
        expect(b.subarray(0, CHUNK_SIZE).toString('utf8').endsWith(' ')).toBe(true);
        expect(b.subarray(CHUNK_SIZE).toString('utf8').startsWith('step 10/100 loss=0.31\n')).toBe(true);
      }],
    ];
    for (const [id, start, verifySplit] of cases) {
      const prefix = 'x'.repeat(CHUNK_SIZE - 1 - start.length);
      const buf = Buffer.from(`${prefix} step 10/100 loss=0.31\nstep 11/100 loss=0.25\n`, 'utf8');
      verifySplit(buf);
      const res = await runStaticCase(id, buf, 1);
      expect([res.polls, res.runningUpdates, res.partials, res.record?.logOffset]).toEqual([2, 2, [true, false], buf.length]);
      expect(toPairs(res.record?.metrics.lossHistory)).toEqual([[10, 0.31], [11, 0.25]]);
      expect([res.record?.metrics.step, res.record?.metrics.loss]).toEqual([11, 0.25]);
      expect(res.logs.map((l) => [l.level, l.message])).toEqual([['metric', `${prefix} step 10/100 loss=0.31`], ['metric', 'step 11/100 loss=0.25']]);
    }
  });

  it('buffers a 3-chunk (>135000B) alive single line without early parsing or busy-spinning', async () => {
    const dir = makeTempDir('stelaxis-p02-ll-alive-');
    const db = openDb(path.join(dir, 'alive.sqlite'));
    try {
      const h = openHarness(db, 'alive-3chunk');
      const chunk1 = `${'a'.repeat(CHUNK_SIZE - 21)} step 10/100 loss=0.3`;
      const chunk2 = `1 ${'b'.repeat(CHUNK_SIZE - 2)}`;
      const chunk3 = `${'c'.repeat(5_000)}\n`;
      const totalBytes = Buffer.byteLength(chunk1 + chunk2 + chunk3, 'utf8');
      expect(totalBytes).toBeGreaterThan(135_000);
      const logFile = path.join(dir, 'train.log');
      fs.writeFileSync(logFile, chunk1, 'utf8');
      fs.writeFileSync(path.join(dir, 'train.pid'), String(MOCK_ALIVE_PID), 'utf8');
      let alivePid: number | null = MOCK_ALIVE_PID;
      let doneAt = 0;
      const sleepGaps: number[] = [];
      const p = makePythonProvider(dir, {
        getAlivePid: () => alivePid,
        maxPolls: 5,
        beforePoll: (poll) => {
          if (poll > 1) sleepGaps.push(performance.now() - doneAt);
          if (poll === 2 || poll === 3) {
            expect([toPairs(h.orch.getRun('alive-3chunk')?.metrics.lossHistory), h.orch.listLogs('alive-3chunk', { limit: 10 }).length, h.getRunningUpdates()]).toEqual([[], 0, poll - 1]);
            fs.appendFileSync(logFile, poll === 2 ? chunk2 : chunk3, 'utf8');
          } else if (poll === 4) {
            expect([toPairs(h.orch.getRun('alive-3chunk')?.metrics.lossHistory), h.getRunningUpdates()]).toEqual([[[10, 0.31]], 3]);
            alivePid = null;
            fs.writeFileSync(path.join(dir, 'train.exit'), '0', 'utf8');
          }
        },
        afterPoll: () => { doneAt = performance.now(); },
      });
      await h.invoke(makeCtrl('alive-3chunk'), p.provider, dir, 60);
      expect(sleepGaps.every((gap) => gap >= 35)).toBe(true);
      expect([p.getPolls(), h.getRunningUpdates(), p.partials]).toEqual([4, 3, [true, true, false, false]]);
      const record = h.orch.getRun('alive-3chunk');
      expect([record?.status, record?.logOffset, toPairs(record?.metrics.lossHistory)]).toEqual(['completed', totalBytes, [[10, 0.31]]]);
      expect(h.orch.listLogs('alive-3chunk', { limit: 10 }).map((l) => [l.level, l.message])).toEqual([['metric', (chunk1 + chunk2 + chunk3).trim()]]);
    } finally { closeDb(db); cleanupDir(dir); }
  });

  it('flushes unterminated >65536B single lines at true EOF across cross-chunk tail and alive exit', async () => {
    const crossLine = `${'x'.repeat(CHUNK_SIZE * 2 - 21)} step 10/100 loss=0.31`;
    const crossRes = await runStaticCase('eof-long', crossLine, 0);
    expect([crossRes.polls, crossRes.runningUpdates, crossRes.partials, crossRes.record?.status, crossRes.record?.logOffset]).toEqual([3, 3, [true, true, false], 'completed', Buffer.byteLength(crossLine, 'utf8')]);
    expect(toPairs(crossRes.record?.metrics.lossHistory)).toEqual([[10, 0.31]]);
    expect(crossRes.logs.map((l) => [l.level, l.message])).toEqual([['metric', crossLine]]);

    const dir = makeTempDir('stelaxis-p02-ll-eof-flush-');
    const db = openDb(path.join(dir, 'flush.sqlite'));
    try {
      const h = openHarness(db, 'eof-empty-flush');
      const line = `${'x'.repeat(CHUNK_SIZE - 22)} step 10/100 loss=0.31`;
      expect(Buffer.byteLength(line, 'utf8')).toBe(CHUNK_SIZE);
      fs.writeFileSync(path.join(dir, 'train.log'), line, 'utf8');
      fs.writeFileSync(path.join(dir, 'train.pid'), String(MOCK_ALIVE_PID), 'utf8');
      let alivePid: number | null = MOCK_ALIVE_PID;
      const p = makePythonProvider(dir, {
        getAlivePid: () => alivePid,
        maxPolls: 4,
        beforePoll: (poll) => {
          if (poll !== 2) return;
          expect([toPairs(h.orch.getRun('eof-empty-flush')?.metrics.lossHistory), h.orch.listLogs('eof-empty-flush', { limit: 10 }).length]).toEqual([[], 0]);
          alivePid = null;
          fs.writeFileSync(path.join(dir, 'train.exit'), '0', 'utf8');
        },
      });
      await h.invoke(makeCtrl('eof-empty-flush'), p.provider, dir);
      expect([p.getPolls(), h.getRunningUpdates(), p.partials]).toEqual([2, 2, [true, false]]);
      expect([h.orch.getRun('eof-empty-flush')?.status, toPairs(h.orch.getRun('eof-empty-flush')?.metrics.lossHistory)]).toEqual(['completed', [[10, 0.31]]]);
      expect(h.orch.listLogs('eof-empty-flush', { limit: 10 }).map((l) => [l.level, l.message])).toEqual([['metric', line]]);
    } finally { closeDb(db); cleanupDir(dir); }
  });

  it('caps >300000B giant lines at 256 KiB, keeps overflow prefix in logs, and handles UTF-16 surrogate boundaries', async () => {
    const prefix = 'g'.repeat(330_000);
    const tail = ' step 10/100 loss=0.31';
    const asciiRes = await runStaticCase('giant-ascii', `${prefix}${tail}\n`, 1);
    expect([asciiRes.polls, asciiRes.runningUpdates, asciiRes.partials]).toEqual([6, 6, [true, true, true, true, true, false]]);
    expect(asciiRes.record?.logOffset).toBe(Buffer.byteLength(`${prefix}${tail}\n`, 'utf8'));
    const infoLogs = asciiRes.logs.filter((l) => l.level === 'info');
    const metricLogs = asciiRes.logs.filter((l) => l.level === 'metric');
    expect([infoLogs.length, infoLogs[0]?.message.length, metricLogs.length]).toEqual([1, CHUNK_SIZE * 5 - TAIL_KEEP_CHARS, 1]);
    expect(metricLogs[0]?.message.endsWith(tail)).toBe(true);
    expect(`${infoLogs[0]?.message ?? ''}${metricLogs[0]?.message ?? ''}`).toBe(`${prefix}${tail}`);
    expect(toPairs(asciiRes.record?.metrics.lossHistory)).toEqual([[10, 0.31]]);

    const emojiLine = `${'🚀'.repeat(147_356)}z${'🚀'.repeat(100)} step 10/100 loss=0.31`;
    const emojiRes = await runStaticCase('giant-surrogate', `${emojiLine}\n`, 1);
    const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(emojiRes.record?.logOffset).toBe(Buffer.byteLength(`${emojiLine}\n`, 'utf8'));
    expect(emojiRes.logs.map((l) => [l.level, l.message.length])).toEqual([['info', 286_718], ['metric', emojiLine.length - 286_718]]);
    expect(emojiRes.logs.every((l) => !l.message.includes('\uFFFD') && !loneSurrogateRe.test(l.message))).toBe(true);
    expect(emojiRes.logs.map((l) => l.message).join('')).toBe(emojiLine);
    expect(toPairs(emojiRes.record?.metrics.lossHistory)).toEqual([[10, 0.31]]);
  });

  it('keeps 200-point window, 1 event/poll, UTF-8 safety, cancel ignoreCancel=true, and auto-stop guard', async () => {
    const emojiBody = '🚀'.repeat(16_500);
    const payload = `${span(1, 20).map(stepLine).join('\n')}\n${emojiBody}\n${span(21, 230).map(stepLine).join('\n')}\n`;
    const buf = Buffer.from(payload, 'utf8');
    expect((buf[CHUNK_SIZE]! & 0xc0) === 0x80).toBe(true);
    const winRes = await runStaticCase('window-utf8', buf, 1);
    expect([winRes.runningUpdates, winRes.record?.logOffset]).toEqual([winRes.polls, buf.length]);
    expect(winRes.logs.every((l) => !l.message.includes('\uFFFD'))).toBe(true);
    expect(winRes.logs.filter((l) => l.level === 'info').map((l) => l.message).join('')).toBe(emojiBody);
    expect(toPairs(winRes.record?.metrics.lossHistory)).toEqual(span(31, 230).map((s): [number, number] => [s, stepLoss(s)]));

    const dir = makeTempDir('stelaxis-p02-ll-guards-');
    const db = openDb(path.join(dir, 'guards.sqlite'));
    try {
      const cancelH = openHarness(db, 'cancel-partial', true, false);
      fs.writeFileSync(path.join(dir, 'train.log'), `${'a'.repeat(CHUNK_SIZE - 21)} step 10/100 loss=0.3`, 'utf8');
      fs.writeFileSync(path.join(dir, 'train.pid'), String(MOCK_ALIVE_PID), 'utf8');
      const ctrl = makeCtrl('cancel-partial');
      const cancelP = makePythonProvider(dir, {
        getAlivePid: () => MOCK_ALIVE_PID,
        maxPolls: 3,
        afterPoll: (poll, meta) => { if (poll === 1) { expect(meta.partial).toBe(true); ctrl.cancelled = true; } },
      });
      await cancelH.invoke(ctrl, cancelP.provider, dir);
      expect(cancelP.execCalls.some((c) => c.script.includes('kill -TERM') && c.opts?.ignoreCancel === true)).toBe(true);
      expect([cancelP.getReleases(), cancelH.orch.getRun('cancel-partial')?.status, cancelH.orch.getRun('cancel-partial')?.metrics.autoStopped, toPairs(cancelH.orch.getRun('cancel-partial')?.metrics.lossHistory)]).toEqual([0, 'stopped', false, []]);

      const splitLog = `${'x'.repeat(CHUNK_SIZE - 21)} step 10/100 loss=0.31\n`;
      for (const [id, fileCount, expectRelease] of [['stop-ok', 1, 1], ['stop-empty', 0, 0]] as const) {
        const subDir = makeTempDir(`stelaxis-p02-ll-${id}-`);
        fs.writeFileSync(path.join(subDir, 'train.log'), splitLog, 'utf8');
        fs.writeFileSync(path.join(subDir, 'train.exit'), '0', 'utf8');
        const h = openHarness(db, id, true, false);
        const p = makePythonProvider(subDir, { maxPolls: 4, downloadAndExtractDir: async () => ({ downloadedBytes: 4096, fileCount }) });
        await h.invoke(makeCtrl(id), p.provider, subDir);
        expect([p.getReleases(), h.orch.getRun(id)?.status, h.orch.getRun(id)?.metrics.autoStopped, toPairs(h.orch.getRun(id)?.metrics.lossHistory)]).toEqual([expectRelease, 'completed', expectRelease === 1, [[10, 0.31]]]);
        cleanupDir(subDir);
      }
    } finally { closeDb(db); cleanupDir(dir); }
  });
});
