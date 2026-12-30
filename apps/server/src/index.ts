import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { legacyImportInWorker, runLegacyImport } from './legacyImportWorker.js';
import { createStelaxisServer, type StelaxisServerContext } from './app.js';
import { attachRuntimeBenchIpc, trackRuntimeBenchTimers } from './runtimeBenchIpc.js';
import { listenLoopback } from './listenLoopback.js';
import { serverVersion } from './serverVersion.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = process.env.STELAXIS_ROOT_DIR
  ? path.resolve(process.env.STELAXIS_ROOT_DIR)
  : path.resolve(__dirname, '..', '..', '..');
const dataDir = process.env.STELAXIS_DATA_DIR
  ? path.resolve(process.env.STELAXIS_DATA_DIR)
  : path.join(rootDir, 'data');
const port = Number(process.env.STELAXIS_PORT || process.env.PORT || 8675);
const host = process.env.STELAXIS_HOST || '127.0.0.1';
// Fault bound. Successful EOF waits only for actual cleanup.
const shutdownDeadlineMs = 60_000;

const traceStartup = process.env.STELAXIS_RUNTIME_BENCH_TRACE === '1'
  ? (phase: string) => {
      process.stdout.write('STELAXIS_BENCH_PHASE ' + JSON.stringify({ phase, uptimeMs: process.uptime() * 1000 }) + '\n');
    }
  : undefined;
if (isMainThread) traceStartup?.('entry');
const benchTimers = trackRuntimeBenchTimers();
let context: StelaxisServerContext | undefined;
let stopping = false;

async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  const failsafe = setTimeout(() => process.exit(1), shutdownDeadlineMs);
  failsafe.unref();
  if (!context) return; // The startup continuation closes its context before announcing ready.
  try {
    await context.close();
    process.exit(0);
  } catch (err) {
    console.error('[stelaxis-server] shutdown failed:', err instanceof Error ? err.message : 'unknown');
    process.exit(1);
  }
}

async function main(): Promise<void> {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('微内核只能绑定有效的环回地址和端口');
  }
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  if (process.env.STELAXIS_SHUTDOWN_ON_STDIN_EOF === '1') {
    process.stdin.once('end', () => void shutdown());
    process.stdin.once('close', () => void shutdown());
    process.stdin.once('error', () => void shutdown());
    process.stdin.resume();
  }

  const ctx = await createStelaxisServer({
    rootDir, dataDir, legacyDbPath: process.env.STELAXIS_LEGACY_DB_PATH,
    legacyImporter: import.meta.url.endsWith('.js') ? paths => legacyImportInWorker(new URL(import.meta.url), paths) : undefined,
    kernelLogPath: process.env.STELAXIS_DESKTOP_KERNEL_LOG, deferReady: true,
  });
  context = ctx;
  traceStartup?.('server.configured');
  if (stopping) {
    await ctx.close();
    process.exit(0);
  }
  // Reserve our endpoint before starting providers. Until discovery finishes,
  // even /health returns 503, so no caller can mistake a partial boot for readiness.
  const boundPort = await listenLoopback(ctx.app, host, port, process.env.STELAXIS_ALLOW_PORT_FALLBACK === '1');
  traceStartup?.('server.bound');
  if (stopping) return;
  await ctx.plugins.discoverAndLoadAll(traceStartup);
  traceStartup?.('plugins.ready');
  if (stopping) return;

  ctx.publishControlToken(boundPort);
  attachRuntimeBenchIpc(ctx, benchTimers);
  traceStartup?.('control.published');
  console.log('STELAXIS_KERNEL_READY ' + JSON.stringify({ ...ctx.instance, port: boundPort }));
  console.log(`[stelaxis-server] Stelaxis ${serverVersion} listening on http://${host.includes(':') ? '[' + host + ']' : host}:${boundPort}`);

  ctx.importLegacyHistory();
  void ctx.runs.reconcileActiveRuns({ isPluginDisabled: (id) => ctx.plugins.isPluginDisabled(id) })
    .then(({ reattached, orphaned, deferred }) => {
      if (reattached || orphaned || deferred) {
        console.log(`[stelaxis-server] reconciled active runs: reattached=${reattached}, deferred=${deferred}, orphaned=${orphaned}`);
      }
    })
    .catch((err) => {
      console.warn('[stelaxis-server] reconcileActiveRuns failed:', err instanceof Error ? err.message : err);
    });
}

if (!isMainThread) {
  void runLegacyImport(workerData).then(result => parentPort?.postMessage(result));
} else main().catch(async (err: unknown) => {
  if (stopping) return;
  console.error('[stelaxis-server] startup failed:', err instanceof Error ? err.message : 'unknown');
  try {
    await context?.close();
  } catch {
    // Preserve the startup failure status.
  }
  process.exit(1);
});
