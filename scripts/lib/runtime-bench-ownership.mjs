import fs from 'node:fs';
import http from 'node:http';
import { spawnRuntime } from './runtime-bench-process.mjs';
import { openSse } from './runtime-bench-measure.mjs';

export async function collisionSample(options, data) {
  const mock = http.createServer((_, res) => { res.end('owned local benchmark witness'); });
  const sample = { passed: false };
  let runtime;
  try {
    await new Promise((resolve, reject) => {
      mock.once('error', reject);
      mock.listen(0, '127.0.0.1', resolve);
    });
    const port = mock.address().port;
    const sentinel = JSON.stringify({ pid: process.pid, token: 'fake-other-token', launchId: '0'.repeat(32) });
    runtime = spawnRuntime(options, data, {
      port, prepare: (tokenFile) => fs.writeFileSync(tokenFile, sentinel, { flag: 'wx' }),
    });
    const exit = await runtime.waitExit();
    const witness = await fetch('http://127.0.0.1:' + port + '/api/core/health', {
      headers: { Connection: 'close' }, signal: AbortSignal.timeout(1000),
    });
    const untouched = fs.readFileSync(runtime.tokenFile, 'utf8') === sentinel;
    const available = witness.ok && await witness.text() === 'owned local benchmark witness';
    const markers = runtime.markers.length;
    Object.assign(sample, { code: exit.code, markers, untouched, available,
      passed: exit.code === 1 && markers === 0 && untouched && available });
  } catch (error) {
    sample.error = error.message;
    sample.runtime = runtime?.log();
  } finally {
    const witnessClosed = mock.listening ? new Promise((resolve) => mock.close(resolve)) : undefined;
    const cleanup = await Promise.allSettled([runtime?.cleanup(), witnessClosed]);
    sample.cleanupError = cleanup.find((outcome) => outcome.status === 'rejected')?.reason?.message;
    sample.offlineAttempts = runtime?.offlineAttempts();
  }
  return sample;
}

export async function restartSample(options, data) {
  const sample = { passed: false };
  let before;
  let after;
  let stream;
  try {
    before = spawnRuntime(options, data);
    const original = await before.ready();
    const stale = fs.readFileSync(before.tokenFile, 'utf8');
    // Crash only this throw-away sidecar to exercise an authentic stale token.
    if (!before.child.kill('SIGKILL')) throw new Error('Could not terminate the owned restart fixture');
    const crash = await before.waitExit();
    const stalePreserved = fs.readFileSync(before.tokenFile, 'utf8') === stale;

    after = spawnRuntime(options, data, { reuseData: true });
    const next = await after.ready();
    const newToken = JSON.parse(fs.readFileSync(after.tokenFile, 'utf8')).token;
    const rotated = newToken !== JSON.parse(stale).token && next.marker.launchId !== original.marker.launchId;
    stream = await openSse(next.baseUrl);
    const shutdown = await after.eof(stream);
    Object.assign(sample, {
      oldLaunch: original.marker.launchId, newLaunch: next.marker.launchId, stalePreserved, rotated,
      crashed: crash.code !== 0 && crash.signal === 'SIGKILL', shutdown,
    });
    sample.passed = sample.crashed && stalePreserved && rotated && shutdown.code === 0 && shutdown.tokenRemoved && shutdown.sseEnded;
  } catch (error) {
    sample.error = error.message;
    sample.runtime = (after ?? before)?.log();
  } finally {
    stream?.abort();
    const cleanup = await Promise.allSettled([before?.cleanup(), after?.cleanup()]);
    sample.cleanupError = cleanup.find((outcome) => outcome.status === 'rejected')?.reason?.message;
    if (before && after) sample.offlineAttempts = after.offlineAttempts();
  }
  return sample;
}
