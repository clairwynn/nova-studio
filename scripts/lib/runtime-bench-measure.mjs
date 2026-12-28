import { officialPluginCount } from './desktop-runtime-assets.mjs';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fetchJson, spawnRuntime, waitFor } from './runtime-bench-process.mjs';

const runId = 'p20-bench-run';
const logTarget = 10_000;
const pointTarget = 200;
const roundTarget = 20;
const earlyLifecycleSnapshotMs = 60;
const settledLifecycleSnapshotMs = 1100;

function requireState(condition, message) {
  if (!condition) throw new Error(message);
}

export async function openSse(baseUrl) {
  const controller = new AbortController();
  const connected = Promise.withResolvers();
  void connected.promise.catch(() => {});
  let response;
  try {
    response = await waitFor(fetch(baseUrl + '/api/core/events', { signal: controller.signal }), 'SSE response');
  } catch (error) {
    controller.abort();
    throw error;
  }
  if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('text/event-stream') || !response.body) {
    controller.abort();
    throw new Error('The real SSE route did not return a stream');
  }

  let warmup = 0;
  let logs = 0;
  let points = 0;
  let naturalEnd = false;
  let largestChunkBytes = 0;
  let eofWitnesses = 0;
  let resumeConsumer;
  let paused;
  async function readStream() {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body) {
      if (paused) await paused;
      largestChunkBytes = Math.max(largestChunkBytes, chunk.byteLength);
      buffer += decoder.decode(chunk, { stream: true });
      for (let frameEnd = buffer.indexOf('\n\n'); frameEnd >= 0; frameEnd = buffer.indexOf('\n\n')) {
        const frame = buffer.slice(0, frameEnd);
        buffer = buffer.slice(frameEnd + 2);
        if (frame.startsWith('event: connected\n')) connected.resolve();
        if (!frame.startsWith('event: stelaxis\ndata: ')) continue;
        const ev = JSON.parse(frame.slice('event: stelaxis\ndata: '.length));
        if (ev.type === 'run.log' && ev.runId === runId) {
          const entry = ev.entry;
          if (warmup < 100) {
            requireState(entry.seq === warmup + 1 && entry.message === 'p20-warmup', 'Unexpected warmup event');
            warmup++;
          } else {
            const number = logs + 1;
            requireState(entry.seq === number + 100 && entry.step === number && entry.loss === 0.625 &&
              entry.message === 'p20-log-' + number + ' 本地模拟训练监控', 'Missing, duplicate or incorrect log event at ' + number);
            logs++;
          }
        }
        if (ev.type === 'run.updated' && ev.run.id === runId &&
            ev.run.status === 'completed' && ev.run.metrics.message === 'p20-eof-witness') eofWitnesses++;
        if (ev.type === 'run.updated' && ev.run.id === runId && ev.run.status === 'running' && ev.run.metrics.step !== undefined) {
          const number = points + 1;
          requireState(ev.run.metrics.step === number && ev.run.metrics.loss === 1 / number,
            'Missing, duplicate or incorrect loss event at ' + number);
          points++;
        }
      }
      requireState(buffer.length < 1024 * 1024, 'SSE sent an oversized partial frame');
    }
    requireState(buffer === '', 'SSE ended midway through a frame');
    naturalEnd = true;
  }

  const drained = readStream();
  void drained.catch(() => {});
  const waitForEvents = async (expectation) => {
    const start = performance.now();
    while (performance.now() - start < 15_000) {
      if (warmup >= (expectation.warmup ?? 0) && logs >= (expectation.logs ?? 0) && points >= (expectation.points ?? 0)) return;
      await Promise.race([delay(4), drained]);
      requireState(!naturalEnd, 'The SSE connection closed before expected events');
    }
    throw new Error('SSE did not deliver ' + JSON.stringify(expectation));
  };

  try {
    await waitFor(Promise.race([connected.promise, drained.then(() => { throw new Error('SSE closed early'); })]), 'SSE connected frame');
  } catch (error) {
    controller.abort();
    throw error;
  }
  return {
    drained, waitForEvents, ended: () => naturalEnd,
    counts: () => ({ warmup, logs, points, largestChunkBytes, eofWitnesses }),
    pause: () => {
      const { promise, resolve } = Promise.withResolvers();
      paused = promise;
      resumeConsumer = () => { paused = undefined; resolve(); };
      return resumeConsumer;
    },
    abort: () => { resumeConsumer?.(); controller.abort(); },
  };
}

export function eofPass(eof) {
  return eof.ms < 200 && eof.code === 0 && eof.signal === null && eof.tokenRemoved &&
    eof.sseEnded && eof.readinessMarkers === 1;
}

async function releaseRuntime(runtime, stream, sample) {
  stream?.abort();
  try {
    await runtime?.cleanup();
  } catch (error) {
    sample.cleanupError = error.message;
  }
}

export async function coldSample(options, data) {
  let runtime;
  let stream;
  const sample = { coldPass: false, eofPass: false };
  try {
    runtime = spawnRuntime(options, data);
    sample.ready = await runtime.ready();
    stream = await openSse(sample.ready.baseUrl);
    sample.eof = await runtime.eof(stream);
    sample.coldPass = sample.ready.coldMs < 1500;
    sample.eofPass = eofPass(sample.eof);
  } catch (error) {
    sample.error = error.message;
    sample.runtime = runtime?.log();
  } finally {
    await releaseRuntime(runtime, stream, sample);
    sample.offlineAttempts = runtime?.offlineAttempts();
  }
  return sample;
}

export function statsDelta(before, after) {
  const dimensions = {
    timers: after.trackedTimers - before.trackedTimers,
    listenerCount: after.processListeners - before.processListeners,
    eventListeners: after.events.listeners - before.events.listeners,
    eventChannels: after.events.channels - before.events.channels,
    plugins: Object.fromEntries(Object.keys(before.plugins).map((key) => [key, after.plugins[key] - before.plugins[key]])),
    resources: Object.fromEntries([...new Set([...Object.keys(before.resources), ...Object.keys(after.resources)])].sort()
      .map((kind) => [kind, (after.resources[kind] ?? 0) - (before.resources[kind] ?? 0)])),
    sseConnections: after.sse.connections - before.sse.connections,
  };
  return {
    ...dimensions,
    zeroGrowth: Object.values(dimensions).flatMap((value) => typeof value === 'object' ? Object.values(value) : [value])
      .every((difference) => difference === 0),
  };
}

export async function cyclePlugins(baseUrl) {
  const catalog = await fetchJson(baseUrl + '/api/core/plugins', undefined, false);
  const list = catalog.plugins.filter((plugin) => plugin.sourceType === 'builtin' && plugin.status === 'active');
  requireState(list.length === officialPluginCount, 'Expected all enabled official plugins before lifecycle stress');
  const history = [];
  for (let index = 0; index < roundTarget; index++) {
    const id = list[index % list.length].manifest.id;
    const endpoint = baseUrl + '/api/core/plugins/' + encodeURIComponent(id) + '/';
    const request = { method: 'POST' };
    const { plugin: disabled } = await fetchJson(endpoint + 'disable', request);
    const { plugin: enabled } = await fetchJson(endpoint + 'enable', request);
    const { plugin: reloaded } = await fetchJson(endpoint + 'reload', request);
    requireState(disabled.enabled === false && disabled.status === 'disabled' &&
      enabled.enabled === true && enabled.status === 'active' &&
      reloaded.enabled === true && reloaded.status === 'active' && enabled.loadedAt !== reloaded.loadedAt,
      'Unexpected lifecycle result for ' + id);
    history.push({ id, disabled: disabled.status, enabled: enabled.loadedAt, reloaded: reloaded.loadedAt });
  }
  return history;
}

export async function stressSample(options, data, { trace = false } = {}) {
  let runtime;
  let stream;
  const result = {};
  try {
    runtime = spawnRuntime(options, data, { stress: true, trace });
    result.ready = await runtime.ready();
    const { baseUrl } = result.ready;
    stream = await openSse(baseUrl);
    await runtime.ipc('prepare');
    await stream.waitForEvents({ warmup: 100 });
    const before = await runtime.ipc('settled');
    const started = performance.now();
    let peakRss = before.memory.rss;
    let peakPending = before.sse.pendingBytes;
    for (let sent = 0; sent < logTarget; sent += 250) {
      const { logs } = await runtime.ipc('logs', 250);
      await stream.waitForEvents({ logs });
      const snapshot = await runtime.ipc('snapshot');
      peakRss = Math.max(peakRss, snapshot.memory.rss);
      peakPending = Math.max(peakPending, snapshot.sse.maxPendingBytes);
    }
    for (let sent = 0; sent < pointTarget; sent += 50) {
      const { points } = await runtime.ipc('loss', 50);
      await stream.waitForEvents({ points });
      const snapshot = await runtime.ipc('snapshot');
      peakRss = Math.max(peakRss, snapshot.memory.rss);
      peakPending = Math.max(peakPending, snapshot.sse.maxPendingBytes);
    }
    const durationMs = performance.now() - started;
    await delay(150);
    const after = await runtime.ipc('settled');
    const { stored, lossHistory } = await runtime.ipc('result');
    const counts = stream.counts();
    const pointsValid = lossHistory.length === pointTarget &&
      lossHistory.every((point, index) => point.step === index + 1 && point.loss === 1 / (index + 1));
    const retentionValid = stored.count >= 5000 && stored.count <= 5249 &&
      stored.first === stored.last - stored.count + 1 && stored.last === logTarget + 100;
    const rssDelta = after.memory.rss - before.memory.rss;
    const burstPass = before.gc && after.gc && counts.logs === logTarget && counts.points === pointTarget &&
      counts.warmup === 100 && retentionValid && pointsValid && rssDelta < 40 * 1024 * 1024 &&
      after.sse.connections === 1 && after.sse.pendingBytes === 0 && after.sse.slowConsumers === 0 &&
      after.events.listeners === before.events.listeners;
    result.burst = { before, after, counts, durationMs, rssDelta, peakRss, peakPending, stored,
      storedLossPoints: lossHistory.length, pointsValid, retentionValid, passed: burstPass };

    await runtime.ipc('complete');
    // Keep the early samples and wait symmetrically for the HTTP Date cache to
    // expire. That transient Node timer is visible in the raw evidence.
    const lifecycleSnapshot = async () => {
      await delay(earlyLifecycleSnapshotMs);
      const early = await runtime.ipc('snapshot');
      await delay(settledLifecycleSnapshotMs - earlyLifecycleSnapshotMs);
      return { early, settled: await runtime.ipc('settled') };
    };
    const baseline = await lifecycleSnapshot();
    const rounds = await cyclePlugins(baseUrl);
    const health = await fetchJson(baseUrl + '/api/core/health');
    const measured = await lifecycleSnapshot();
    const delta = statsDelta(baseline.settled, measured.settled);
    const earlyDelta = statsDelta(baseline.early, measured.early);
    result.lifecycle = {
      before: baseline.settled, after: measured.settled, delta, rounds, health,
      early: { before: baseline.early, after: measured.early, delta: earlyDelta, afterMs: earlyLifecycleSnapshotMs },
      settledAfterMs: settledLifecycleSnapshotMs,
      passed: rounds.length === roundTarget && new Set(rounds.map((round) => round.id)).size === officialPluginCount &&
        delta.zeroGrowth && health.pluginsActive === officialPluginCount && health.runsActive === 0,
    };

    const resume = stream.pause();
    try {
      await runtime.ipc('eofWitness');
      const ending = runtime.eof(stream);
      void ending.catch(() => {});
      await runtime.waitExit();
      resume();
      result.eof = await ending;
      result.eofWitnesses = stream.counts().eofWitnesses;
      result.eofPass = eofPass(result.eof) && result.eofWitnesses === 1;
    } finally {
      resume();
    }
  } catch (error) {
    result.error = error.message;
    result.runtime = runtime?.log();
    result.eofPass = false;
  } finally {
    await releaseRuntime(runtime, stream, result);
    result.offlineAttempts = runtime?.offlineAttempts();
  }
  return result;
}
