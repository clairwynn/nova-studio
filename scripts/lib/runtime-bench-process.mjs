import { officialPluginCount } from './desktop-runtime-assets.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const preload = fileURLToPath(new URL('./runtime-bench-offline.cjs', import.meta.url));
const deadlineMs = 15_000;
const phasePrefix = 'STELAXIS_BENCH_PHASE ';
const readyPrefix = 'STELAXIS_KERNEL_READY ';
const streamCaptureLimit = 8192;

export async function waitFor(promise, label, ms = deadlineMs) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + ' timed out')), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function isolatedEnv(runtime, node, data, port, stress, trace) {
  const env = {};
  for (const name of ['SYSTEMROOT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  for (const name of ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TMP', 'TEMP']) env[name] = data;
  return {
    ...env,
    PATH: path.dirname(node),
    STELAXIS_ROOT_DIR: runtime,
    STELAXIS_DATA_DIR: data,
    STELAXIS_HOST: '127.0.0.1',
    STELAXIS_PORT: String(port),
    STELAXIS_SHUTDOWN_ON_STDIN_EOF: '1',
    STELAXIS_DISABLE_AUTO_PROXY: '1',
    STELAXIS_DISABLE_OS_OPEN: '1',
    STELAXIS_RUNTIME_BENCH: stress ? '1' : '0',
    STELAXIS_RUNTIME_BENCH_TRACE: trace ? '1' : '0',
  };
}

export function spawnRuntime(options, data, { stress = false, port = 0, prepare, reuseData = false, trace = false } = {}) {
  if (reuseData) {
    if (!fs.lstatSync(data).isDirectory()) throw new Error('The owned prior data directory is unavailable');
  } else {
    fs.mkdirSync(data);
  }
  const tokenFile = path.join(data, 'control-token.json');
  const offlineLog = path.join(data, 'bench-offline-attempts.log');
  prepare?.(tokenFile);
  const args = ['--require', preload];
  if (stress) args.push('--expose-gc');
  args.push(options.entry);
  const startedAt = performance.now();
  const child = spawn(options.node, args, {
    cwd: options.runtime,
    env: isolatedEnv(options.runtime, options.node, data, port, stress, trace),
    windowsHide: true,
    stdio: stress ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let line = '';
  const markers = [];
  const phases = [];
  let spawnMs;
  child.once('spawn', () => { spawnMs = performance.now() - startedAt; });
  const readiness = Promise.withResolvers();
  const exited = Promise.withResolvers();
  void readiness.promise.catch(() => {});
  child.stdin.on('error', () => {});
  child.once('error', (error) => {
    readiness.reject(error);
    exited.resolve({ ms: performance.now(), code: null, signal: null, spawnError: error.code });
  });
  child.once('exit', (code, signal) => {
    exited.resolve({ ms: performance.now(), code, signal });
    readiness.reject(new Error('Runtime exited before readiness (' + (code ?? signal) + ')'));
  });
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout = (stdout + chunk).slice(-streamCaptureLimit);
    line += chunk;
    for (let index = line.indexOf('\n'); index >= 0; index = line.indexOf('\n')) {
      const received = line.slice(0, index).trimEnd();
      line = line.slice(index + 1);
      if (trace && received.startsWith(phasePrefix)) {
        const phase = JSON.parse(received.slice(phasePrefix.length));
        phases.push({ ...phase, parentMs: performance.now() - startedAt });
        continue;
      }
      if (!received.startsWith(readyPrefix)) continue;
      try {
        const marker = JSON.parse(received.slice(readyPrefix.length));
        markers.push(marker);
        readiness.resolve(marker);
      } catch (error) { readiness.reject(error); }
    }
    line = line.slice(-streamCaptureLimit);
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-streamCaptureLimit); });

  let ipcId = 0;
  function ipc(command, count) {
    const id = ++ipcId;
    const response = Promise.withResolvers();
    const receive = (receipt) => {
      if (receipt?.kind !== 'p20-bench' || receipt.id !== id) return;
      if (receipt.ok) response.resolve(receipt.value);
      else response.reject(new Error('IPC ' + command + ': ' + receipt.error));
    };
    child.on('message', receive);
    child.send({ id, command, count }, (error) => { if (error) response.reject(error); });
    return waitFor(response.promise, 'IPC ' + command).finally(() => child.off('message', receive));
  }

  return {
    child, tokenFile, markers, ipc,
    offlineAttempts: () => fs.existsSync(offlineLog) ? fs.readFileSync(offlineLog, 'utf8').trim().split('\n') : [],
    log: () => ({ stdout, stderr }),
    waitExit: () => waitFor(exited.promise, 'Runtime exit'),
    ready: async () => {
      const marker = await waitFor(readiness.promise, 'Owned readiness marker');
      if (marker?.protocol !== 1 || marker.pid !== child.pid || !/^[0-9a-f]{32}$/.test(marker.launchId) ||
          !Number.isInteger(marker.port) || marker.port < 1 || marker.port > 65535) {
        throw new Error('Runtime readiness identity does not match the owned process');
      }
      const baseUrl = 'http://127.0.0.1:' + marker.port;
      const body = await fetchJson(baseUrl + '/api/core/health');
      const coldMs = performance.now() - startedAt;
      const tokenOwner = fs.existsSync(tokenFile) ? JSON.parse(fs.readFileSync(tokenFile, 'utf8')) : null;
      if (body.instance?.protocol !== marker.protocol || body.instance.pid !== marker.pid ||
          body.instance.launchId !== marker.launchId || body.version !== options.version ||
          body.pluginsTotal !== officialPluginCount || body.pluginsActive !== officialPluginCount || body.runsActive !== 0 ||
          tokenOwner?.pid !== marker.pid || tokenOwner.launchId !== marker.launchId || tokenOwner.port !== marker.port) {
        throw new Error('Readiness must match the owned health identity, token and all active official plugins');
      }
      return { baseUrl, coldMs, marker, health: body, ...(trace && { trace: { phases, spawnMs } }) };
    },
    eof: async (stream) => {
      if (!fs.existsSync(tokenFile)) throw new Error('Token file missing before EOF');
      const eofAt = performance.now();
      child.stdin.end();
      const exit = await waitFor(exited.promise, 'Runtime EOF exit');
      await waitFor(stream.drained, 'SSE complete after EOF');
      return {
        ms: exit.ms - eofAt, code: exit.code, signal: exit.signal,
        tokenRemoved: !fs.existsSync(tokenFile), sseEnded: stream.ended(),
        readinessMarkers: markers.length,
      };
    },
    cleanup: async () => {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
      child.stdin.end();
      try {
        await waitFor(exited.promise, 'Cleanup EOF', 4500);
      } catch {
        child.kill();
        await waitFor(exited.promise, 'Cleanup owned process', 3000);
      }
    },
  };
}

export async function fetchJson(url, options, expectOk = true) {
  const response = await fetch(url, {
    ...options, headers: { Connection: 'close' }, signal: AbortSignal.timeout(deadlineMs),
  });
  const body = await response.json();
  if (response.status !== 200 || (expectOk && body.ok !== true)) {
    throw new Error(new URL(url).pathname + ' returned HTTP ' + response.status);
  }
  return body;
}
