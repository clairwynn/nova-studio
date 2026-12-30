import { createHook } from 'node:async_hooks';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import type { StelaxisServerContext } from './app.js';

export const benchRunId = 'p20-bench-run';

interface TimerSnapshot { count: number; stacks?: string[]; }

export function trackRuntimeBenchTimers(): (() => TimerSnapshot) | undefined {
  if (process.env.STELAXIS_RUNTIME_BENCH !== '1' || typeof process.send !== 'function') return undefined;
  const trace = process.env.STELAXIS_RUNTIME_BENCH_TRACE === '1';
  const timers = new Map<number, string | undefined>();
  const hook = createHook({
    init: (id, type) => {
      if (type === 'Timeout') timers.set(id, trace ? new Error().stack : undefined);
    },
    destroy: (id) => { timers.delete(id); },
  }).enable();
  process.once('exit', () => hook.disable());
  return () => ({
    count: timers.size,
    ...(trace && { stacks: Array.from(timers.values(), (stack) => stack ?? '') }),
  });
}

function stats(context: StelaxisServerContext, timerSnapshot: () => TimerSnapshot) {
  const timers = timerSnapshot();
  const resources: Record<string, number> = {};
  for (const kind of process.getActiveResourcesInfo()) resources[kind] = (resources[kind] ?? 0) + 1;
  return {
    memory: process.memoryUsage(),
    resources,
    trackedTimers: timers.count,
    ...(timers.stacks && { timerStacks: timers.stacks }),
    processListeners: process.eventNames().reduce((count, name) => count + process.listenerCount(name), 0),
    events: context.events.listenerCounts(),
    plugins: context.plugins.runtimeCounts(),
    sse: context.getEventStreamSnapshot(),
  };
}

interface Request { id: number; command: string; count?: number; }

function readRequest(value: unknown): Request | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.id !== 'number' || !Number.isSafeInteger(candidate.id) || typeof candidate.command !== 'string') return null;
  return {
    id: candidate.id, command: candidate.command,
    count: typeof candidate.count === 'number' && Number.isInteger(candidate.count) ? candidate.count : undefined,
  };
}

/** Test controls are on the parent-owned IPC channel. No HTTP routes are added. */
export function attachRuntimeBenchIpc(context: StelaxisServerContext, timerCount: (() => TimerSnapshot) | undefined): void {
  if (!timerCount) return;
  const countTimers = timerCount;
  let logs = 0;
  let points = 0;
  let started = false;
  const send = (body: object) => { if (process.connected) process.send?.(body); };

  async function execute(request: Request): Promise<unknown> {
    const gc = (globalThis as { gc?: () => void }).gc;
    switch (request.command) {
      case 'prepare': {
        if (started) throw new Error('Benchmark run already exists');
        context.runs.createRun({
          id: benchRunId, pluginId: 'bench.local', providerId: 'bench.local', kind: 'train',
          title: 'Local benchmark', status: 'running', session: null, config: {}, metrics: {}, autoStop: false,
        });
        for (let index = 0; index < 100; index++) context.runs.appendLog(benchRunId, 'info', 'p20-warmup');
        started = true;
        return { warmup: 100 };
      }
      case 'logs': {
        const count = request.count ?? 0;
        if (!started || count < 1 || count > 250 || logs + count > 10_000) throw new Error('Invalid log batch');
        for (let index = 0; index < count; index++) {
          context.runs.appendLog(benchRunId, 'info', 'p20-log-' + (logs + 1) + ' 本地模拟训练监控', { step: logs + 1, loss: 0.625 });
          logs++;
        }
        return { logs };
      }
      case 'loss': {
        const count = request.count ?? 0;
        if (!started || count < 1 || count > 50 || points + count > 200) throw new Error('Invalid loss batch');
        for (let index = 0; index < count; index++) {
          points++;
          context.runs.updateRun(benchRunId, { metrics: { step: points, loss: 1 / points } });
        }
        return { points };
      }
      case 'snapshot':
      case 'settled': {
        await yieldTurn();
        if (request.command === 'settled' && gc) {
          gc();
          await yieldTurn();
          gc();
        }
        await yieldTurn();
        return { ...stats(context, countTimers), gc: Boolean(gc) };
      }
      case 'result': {
        context.runs.flushLogs();
        const row = context.db.db.prepare('SELECT COUNT(*) AS count, MIN(seq) AS first, MAX(seq) AS last FROM run_events WHERE run_id = ?')
          .get(benchRunId);
        return { logs, points, stored: row, lossHistory: context.runs.getRun(benchRunId)?.metrics.lossHistory ?? [] };
      }
      case 'complete':
        context.runs.updateRun(benchRunId, { status: 'completed' });
        return { completed: true };
      case 'eofWitness':
        context.runs.updateRun(benchRunId, { metrics: { message: 'p20-eof-witness' } });
        return { written: true };
      default:
        throw new Error('Unknown benchmark command');
    }
  }

  process.on('message', (message: unknown) => {
    const req = readRequest(message);
    if (!req) return;
    void execute(req).then(
      (value) => send({ kind: 'p20-bench', id: req.id, ok: true, value }),
      (err: unknown) => send({ kind: 'p20-bench', id: req.id, ok: false, error: err instanceof Error ? err.message : 'unknown' }),
    );
  });
}
