import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { EventBus, StelaxisDatabase, RunOrchestrator } from '@stelaxis/core';
import type { ComputeProvider, ComputeSession, ExecResult, LossHistoryPoint, PluginContext, TrainingEngine } from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { parseHeadlessProgressLine } from '../../../plugins/training-engine/tests/compatibility/headless/src/server.js';
import { monitorRemoteAndFinish, type ActiveRunControl } from '../../../plugins/trainer-studio/src/monitor.js';

const PYTHON_BIN = process.platform === 'win32' ? 'python' : 'python3';
const CHUNK_SIZE = 65536;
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
const makeSession = (): ComputeSession => ({
  id: 'sess-boundary', name: 'gpu-boundary', providerId: 'mock.compute', hardware: 'L4', status: 'running', reused: true,
});
const makeCtrl = (runId: string): ActiveRunControl => ({
  runId, abort: new AbortController(), cancelled: false, stopSessionRequested: false,
});
const makeTempDir = (prefix: string): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); trackedDirs.push(d); return d; };
const openDb = (dbPath: string): StelaxisDatabase => { const db = new StelaxisDatabase(dbPath); trackedDbs.push(db); return db; };
const closeDb = (db: StelaxisDatabase | null): void => { if (!db) return; const i = trackedDbs.indexOf(db); if (i >= 0) trackedDbs.splice(i, 1); db.close(); };
const cleanupTempDir = (d: string): void => { const i = trackedDirs.indexOf(d); if (i >= 0) trackedDirs.splice(i, 1); fs.rmSync(d, { recursive: true, force: true }); };

function runEmbeddedPollScript(script: string, cwd: string, alivePid: number | null): string {
  const matched = script.match(POLL_WRAPPER_RE);
  if (!matched?.[1]) throw new Error('Expected monitor.ts python3 heredoc wrapper');
  // Emulate POSIX os.kill(pid, 0) safely on Windows where signal 0 is CTRL_C_EVENT.
  const target = alivePid === null ? -1 : alivePid;
  const prelude = `import os\ndef _k(p, s):\n    if s == 0 and p == ${target}: return None\n    raise ProcessLookupError(p)\nos.kill = _k\n`;
  return execFileSync(PYTHON_BIN, ['-I', '-c', `${prelude}${matched[1]}`], { encoding: 'utf8', cwd, timeout: 10_000 });
}

function makePythonProvider(
  cwd: string,
  opts: { getAlivePid?: () => number | null; maxPolls?: number; beforePoll?: (p: number, s: string) => void; afterPoll?: (p: number) => void } = {},
): { provider: ComputeProvider; getPolls: () => number } {
  let polls = 0;
  const maxPolls = opts.maxPolls ?? 10;
  const provider = {
    extend: async () => ({ ok: true }),
    release: async () => undefined,
    exec: async (_session: ComputeSession, script: string): Promise<ExecResult> => {
      polls += 1;
      if (polls > maxPolls) throw new Error(`Exceeded bounded poll limit (${maxPolls})`);
      opts.beforePoll?.(polls, script);
      const stdout = runEmbeddedPollScript(script, cwd, opts.getAlivePid ? opts.getAlivePid() : null);
      opts.afterPoll?.(polls);
      return { ok: true, exitCode: 0, stdout, stderr: '' };
    },
  } as unknown as ComputeProvider;
  return { provider, getPolls: () => polls };
}

function openHarness(db: StelaxisDatabase, id: string, create: boolean, onRunningUpdate?: () => void) {
  const bus = new EventBus();
  const orch = new RunOrchestrator(db, bus);
  const run = create
    ? orch.createRun({
      id, pluginId: 'stelaxis.trainer-studio', kind: 'train', title: `Boundary ${id}`, status: 'running',
      providerId: 'mock.compute', engineId: 'stelaxis.engine-headless-lora', session: makeSession(),
      remoteRunDir: '.', config: {}, metrics: {}, autoStop: false,
    })
    : orch.getRun(id)!;
  let runningUpdates = 0;
  bus.on('run.updated', (ev) => { if (ev.run.id === id && ev.run.status === 'running') { runningUpdates += 1; onRunningUpdate?.(); } });
  return {
    orch, run, getRunningUpdates: () => runningUpdates,
    invoke: (ctrl: ActiveRunControl, provider: ComputeProvider, dir: string, pollIntervalMs = 1): Promise<void> => monitorRemoteAndFinish({
      ctx: { runs: orch, events: bus.createScoped([]) } as unknown as PluginContext, run, ctrl, provider, engine: realEngine,
      session: makeSession(), remoteRunDir: '.', remoteOutputDir: './out', useDrive: false, localOutputDir: path.join(dir, 'out'), pollIntervalMs,
    }),
  };
}

async function runStaticExitCase(id: string, payload: string | Buffer, exitCode: 0 | 1) {
  const dir = makeTempDir(`stelaxis-p02-mon-${id}-`);
  const db = openDb(path.join(dir, `${id}.sqlite`));
  try {
    const h = openHarness(db, id, true);
    fs.writeFileSync(path.join(dir, 'train.log'), payload);
    fs.writeFileSync(path.join(dir, 'train.exit'), String(exitCode), 'utf8');
    const { provider, getPolls } = makePythonProvider(dir, { maxPolls: 8 });
    const p = h.invoke(makeCtrl(id), provider, dir);
    if (exitCode === 1) await expect(p).rejects.toThrow('退出码 1');
    else await expect(p).resolves.toBeUndefined();
    return { record: h.orch.getRun(id), logs: h.orch.listLogs(id, { limit: 2000 }), polls: getPolls(), runningUpdates: h.getRunningUpdates() };
  } finally {
    closeDb(db);
    cleanupTempDir(dir);
  }
}

describe('P02 monitorRemoteAndFinish host integration (real Python chunking & SQLite)', () => {
  it('drains >65536 exited backlog across decimal, step, aligned, and CRLF boundaries without line splitting', async () => {
    const lfFill = `${'x'.repeat(4095)}\n`.repeat(15);
    const crlfFill = `${'x'.repeat(4094)}\r\n`.repeat(15);
    const lfTail = 'step 10/100 loss=0.31\nstep 11/100 loss=0.25\n';
    const crlfTail = 'step 10/100 loss=0.31\r\nstep 11/100 loss=0.25\r\n';
    const cases: readonly [string, string, (b: Buffer) => void][] = [
      ['decimal', `${lfFill}${'y'.repeat(4095 - 20)}\n${lfTail}`, (b) => {
        expect(b.subarray(0, CHUNK_SIZE).toString('utf8').endsWith('step 10/100 loss=0.3')).toBe(true);
        expect(b.subarray(CHUNK_SIZE).toString('utf8').startsWith('1\n')).toBe(true);
      }],
      ['step', `${lfFill}${'y'.repeat(4095 - 11)}\n${lfTail}`, (b) => {
        expect(b.subarray(0, CHUNK_SIZE).toString('utf8').endsWith('step 10/100')).toBe(true);
        expect(b.subarray(CHUNK_SIZE).toString('utf8').startsWith(' loss=0.31\n')).toBe(true);
      }],
      ['aligned', `${lfFill}${'y'.repeat(4095)}\n${lfTail}`, (b) => {
        expect(b[CHUNK_SIZE - 1]).toBe(0x0a);
        expect(b.subarray(CHUNK_SIZE).toString('utf8').startsWith('step 10/100 loss=0.31\n')).toBe(true);
      }],
      ['crlf', `${crlfFill}${'y'.repeat(4094 - 22)}\r\n${crlfTail}`, (b) => {
        expect([b[CHUNK_SIZE - 1], b[CHUNK_SIZE]]).toEqual([0x0d, 0x0a]);
      }],
    ];
    for (const [id, payload, verify] of cases) {
      const buf = Buffer.from(payload, 'utf8');
      expect(buf.length).toBeGreaterThan(CHUNK_SIZE);
      verify(buf);
      const { record, logs, polls, runningUpdates } = await runStaticExitCase(id, payload, 1);
      expect([polls, runningUpdates, record?.logOffset]).toEqual([2, 2, buf.length]);
      expect(toPairs(record?.metrics.lossHistory)).toEqual([[10, 0.31], [11, 0.25]]);
      expect(logs).toHaveLength(18);
      expect(logs.filter((l) => l.level === 'metric').map((l) => l.message)).toEqual(['step 10/100 loss=0.31', 'step 11/100 loss=0.25']);
    }
  });

  it('captures final unterminated metric line at true EOF when process has exited', async () => {
    const shortRes = await runStaticExitCase('eof-short', 'step 11/100 loss=0.25', 0);
    expect([shortRes.polls, shortRes.record?.status]).toEqual([1, 'completed']);
    expect(toPairs(shortRes.record?.metrics.lossHistory)).toEqual([[11, 0.25]]);
    expect(shortRes.logs.map((l) => l.message)).toContain('step 11/100 loss=0.25');

    const backlog = `${`${'x'.repeat(4095)}\n`.repeat(15)}${'y'.repeat(4075)}\nstep 10/100 loss=0.31\nstep 11/100 loss=0.25`;
    const backlogRes = await runStaticExitCase('eof-backlog', backlog, 0);
    expect([backlogRes.polls, backlogRes.record?.status, backlogRes.record?.logOffset]).toEqual([2, 'completed', Buffer.byteLength(backlog, 'utf8')]);
    expect(toPairs(backlogRes.record?.metrics.lossHistory)).toEqual([[10, 0.31], [11, 0.25]]);
    expect(backlogRes.logs.filter((l) => l.level === 'metric').map((l) => l.message)).toEqual(['step 10/100 loss=0.31', 'step 11/100 loss=0.25']);
  });

  it('holds incomplete trailing line while alive without distorting metrics or busy-spinning', async () => {
    for (const mode of ['single', 'cross-chunk'] as const) {
      const dir = makeTempDir(`stelaxis-p02-alive-${mode}-`);
      const db = openDb(path.join(dir, 'alive.sqlite'));
      try {
        const id = `alive-${mode}`;
        const h = openHarness(db, id, true);
        const prefix = mode === 'cross-chunk' ? `${'x'.repeat(4095)}\n`.repeat(16) : '';
        const logFile = path.join(dir, 'train.log');
        fs.writeFileSync(logFile, `${prefix}step 10/100 loss=0.3`, 'utf8');
        fs.writeFileSync(path.join(dir, 'train.pid'), String(MOCK_ALIVE_PID), 'utf8');
        let alivePid: number | null = MOCK_ALIVE_PID;
        let holdDoneAt = 0;
        let sleepGapMs = 0;
        const holdPoll = mode === 'cross-chunk' ? 2 : 1;
        const finishPoll = holdPoll + 1;
        const { provider, getPolls } = makePythonProvider(dir, {
          getAlivePid: () => alivePid,
          maxPolls: 5,
          beforePoll: (poll) => {
            if (poll !== finishPoll) return;
            sleepGapMs = performance.now() - holdDoneAt;
            expect(toPairs(h.orch.getRun(id)?.metrics.lossHistory)).toEqual([]);
            expect(h.orch.getRun(id)?.metrics.loss).toBeUndefined();
            expect(h.getRunningUpdates()).toBe(mode === 'cross-chunk' ? 1 : 0);
            fs.appendFileSync(logFile, '1\nstep 11/100 loss=0.25', 'utf8');
            alivePid = null;
            fs.writeFileSync(path.join(dir, 'train.exit'), '0', 'utf8');
          },
          afterPoll: (poll) => { if (poll === holdPoll) holdDoneAt = performance.now(); },
        });
        await h.invoke(makeCtrl(id), provider, dir, 60);
        expect([getPolls(), h.getRunningUpdates()]).toEqual([finishPoll, mode === 'cross-chunk' ? 2 : 1]);
        expect(sleepGapMs).toBeGreaterThanOrEqual(35);
        expect(toPairs(h.orch.getRun(id)?.metrics.lossHistory)).toEqual([[10, 0.31], [11, 0.25]]);
      } finally {
        closeDb(db);
        cleanupTempDir(dir);
      }
    }
  });

  it('advances boundedly on >65536 single lines and splits multi-byte UTF-8 cleanly without U+FFFD', async () => {
    const cases = [
      { id: 'ascii', body: 'a'.repeat(145_000), polls: 3, splitUtf8: false },
      { id: 'utf8-2b', body: `a${'é'.repeat(35_000)}`, polls: 2, splitUtf8: true },
      { id: 'utf8-3b', body: '中🚀'.repeat(10_500), polls: 2, splitUtf8: true },
      { id: 'utf8-4b', body: `aaaa${'中🚀'.repeat(10_500)}`, polls: 2, splitUtf8: true },
    ] as const;
    for (const c of cases) {
      const payload = `${c.body}\nstep 10/100 loss=0.31\n`;
      const buf = Buffer.from(payload, 'utf8');
      expect(buf.length).toBeGreaterThan(c.id === 'ascii' ? 140_000 : 70_000);
      if (c.splitUtf8) expect((buf[CHUNK_SIZE]! & 0xc0) === 0x80).toBe(true);
      const { record, logs, polls } = await runStaticExitCase(c.id, payload, 1);
      expect([polls, record?.logOffset]).toEqual([c.polls, buf.length]);
      expect(logs.every((l) => !l.message.includes('\uFFFD'))).toBe(true);
      expect(logs.filter((l) => l.level === 'info').map((l) => l.message).join('')).toBe(c.body);
      expect(toPairs(record?.metrics.lossHistory)).toEqual([[10, 0.31]]);
    }
    const orphanBuf = Buffer.concat([Buffer.alloc(CHUNK_SIZE, 0x80), Buffer.from('\nstep 10/100 loss=0.31\n', 'utf8')]);
    const orphanRes = await runStaticExitCase('orphan-cont', orphanBuf, 1);
    expect([orphanRes.polls, orphanRes.record?.logOffset]).toEqual([2, orphanBuf.length]);
    expect(toPairs(orphanRes.record?.metrics.lossHistory)).toEqual([[10, 0.31]]);
  });

  it('persists 1..150 across SQLite reopen, drains 151..230 across 65536 boundary into 31..230 with 1 event/poll', async () => {
    const dir = makeTempDir('stelaxis-p02-reopen-');
    const dbPath = path.join(dir, 'reopen.sqlite');
    const logFile = path.join(dir, 'train.log');
    const phase1Text = `${span(1, 150).map(stepLine).join('\n')}\n`;
    const phase1Bytes = Buffer.byteLength(phase1Text, 'utf8');
    let activeDb: StelaxisDatabase | null = null;
    try {
      fs.writeFileSync(logFile, phase1Text, 'utf8');
      fs.writeFileSync(path.join(dir, 'train.pid'), String(MOCK_ALIVE_PID), 'utf8');
      activeDb = openDb(dbPath);
      const ctrl1 = makeCtrl('reopen-200');
      const h1 = openHarness(activeDb, 'reopen-200', true, () => { ctrl1.pluginDisposing = true; ctrl1.abort.abort(); });
      const p1 = makePythonProvider(dir, { getAlivePid: () => MOCK_ALIVE_PID, maxPolls: 2 });
      await h1.invoke(ctrl1, p1.provider, dir);
      expect([p1.getPolls(), h1.getRunningUpdates(), h1.orch.getRun('reopen-200')?.logOffset]).toEqual([1, 1, phase1Bytes]);
      closeDb(activeDb);
      activeDb = null;

      // Append >65536 bytes with step 191 straddling phase1Bytes + 65536 (`0.69` | `1\n`).
      const part2a = `${span(151, 190).map(stepLine).join('\n')}\n`;
      const splitPrefix = 'step 191/300 loss=0.69';
      const padBytes = CHUNK_SIZE - splitPrefix.length - Buffer.byteLength(part2a, 'utf8');
      const rem = padBytes % 4096;
      const pad = `${'z'.repeat(4095)}\n`.repeat(Math.floor(padBytes / 4096)) + (rem > 0 ? `${'w'.repeat(rem - 1)}\n` : '');
      const phase2Buf = Buffer.from(`${part2a}${pad}${span(191, 230).map(stepLine).join('\n')}\n`, 'utf8');
      expect(phase2Buf.subarray(0, CHUNK_SIZE).toString('utf8').endsWith(splitPrefix)).toBe(true);
      expect(phase2Buf.subarray(CHUNK_SIZE).toString('utf8').startsWith('1\n')).toBe(true);
      fs.appendFileSync(logFile, phase2Buf);
      fs.writeFileSync(path.join(dir, 'train.exit'), '0', 'utf8');

      activeDb = openDb(dbPath);
      const h2 = openHarness(activeDb, 'reopen-200', false);
      expect([h2.run.status, h2.run.logOffset]).toEqual(['running', phase1Bytes]);
      expect(toPairs(h2.run.metrics.lossHistory)).toEqual(span(1, 150).map((s): [number, number] => [s, stepLoss(s)]));
      const beforeNextPoll: number[] = [];
      let firstScript = '';
      const p2 = makePythonProvider(dir, {
        getAlivePid: () => null,
        maxPolls: 4,
        beforePoll: (poll, script) => { if (poll === 1) firstScript = script; if (poll > 1) beforeNextPoll.push(h2.getRunningUpdates()); },
      });
      await h2.invoke(makeCtrl('reopen-200'), p2.provider, dir);
      expect(firstScript).toContain(`off = ${phase1Bytes}`);
      expect([p2.getPolls(), h2.getRunningUpdates(), beforeNextPoll]).toEqual([2, 2, [1]]);
      closeDb(activeDb);
      activeDb = null;

      activeDb = openDb(dbPath);
      const persisted = new RunOrchestrator(activeDb, new EventBus()).getRun('reopen-200');
      expect([persisted?.status, persisted?.logOffset]).toEqual(['completed', phase1Bytes + phase2Buf.length]);
      expect(toPairs(persisted?.metrics.lossHistory)).toEqual(span(31, 230).map((s): [number, number] => [s, stepLoss(s)]));
    } finally {
      closeDb(activeDb);
      cleanupTempDir(dir);
    }
  });
});
