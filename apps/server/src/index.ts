import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNovaServer, type NovaServerContext } from './app.js';
import { attachRuntimeBenchIpc, trackRuntimeBenchTimers } from './runtimeBenchIpc.js';
import { serverVersion } from './serverVersion.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = process.env.NOVA_ROOT_DIR
  ? path.resolve(process.env.NOVA_ROOT_DIR)
  : path.resolve(__dirname, '..', '..', '..');
const dataDir = process.env.NOVA_DATA_DIR
  ? path.resolve(process.env.NOVA_DATA_DIR)
  : path.join(rootDir, 'data');
const port = Number(process.env.NOVA_PORT || process.env.PORT || 8675);
const host = process.env.NOVA_HOST || '127.0.0.1';
// Fault bound. Successful EOF waits only for actual cleanup.
const shutdownDeadlineMs = 60_000;

const traceStartup = process.env.NOVA_RUNTIME_BENCH_TRACE === '1'
  ? (phase: string) => {
      process.stdout.write('NOVA_BENCH_PHASE ' + JSON.stringify({ phase, uptimeMs: process.uptime() * 1000 }) + '\n');
    }
  : undefined;
traceStartup?.('entry');
const benchTimers = trackRuntimeBenchTimers();
let context: NovaServerContext | undefined;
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
    console.error('[nova-server] shutdown failed:', err instanceof Error ? err.message : 'unknown');
    process.exit(1);
  }
}

async function main(): Promise<void> {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('微内核只能绑定有效的环回地址和端口');
  }
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  if (process.env.NOVA_SHUTDOWN_ON_STDIN_EOF === '1') {
    process.stdin.once('end', () => void shutdown());
    process.stdin.once('close', () => void shutdown());
    process.stdin.once('error', () => void shutdown());
    process.stdin.resume();
  }

  const ctx = await createNovaServer({ rootDir, dataDir, deferReady: true });
  context = ctx;
  traceStartup?.('server.configured');
  if (stopping) {
    await ctx.close();
    process.exit(0);
  }
  // Reserve our endpoint before starting providers. Until discovery finishes,
  // even /health returns 503, so no caller can mistake a partial boot for readiness.
  await ctx.app.listen({ host, port });
  traceStartup?.('server.bound');
  if (stopping) return;
  await ctx.plugins.discoverAndLoadAll(traceStartup);
  traceStartup?.('plugins.ready');
  if (stopping) return;

  const boundAddr = ctx.app.server.address();
  if (!boundAddr || typeof boundAddr === 'string') throw new Error('微内核未绑定有效地址');
  ctx.publishControlToken(boundAddr.port);
  attachRuntimeBenchIpc(ctx, benchTimers);
  traceStartup?.('control.published');
  console.log('NOVA_KERNEL_READY ' + JSON.stringify({ ...ctx.instance, port: boundAddr.port }));
  console.log(`[nova-server] Nova Studio ${serverVersion} listening on http://${host.includes(':') ? '[' + host + ']' : host}:${boundAddr.port}`);

  void ctx.runs.reconcileActiveRuns({ isPluginDisabled: (id) => ctx.plugins.isPluginDisabled(id) })
    .then(({ reattached, orphaned, deferred }) => {
      if (reattached || orphaned || deferred) {
        console.log(`[nova-server] reconciled active runs: reattached=${reattached}, deferred=${deferred}, orphaned=${orphaned}`);
      }
    })
    .catch((err) => {
      console.warn('[nova-server] reconcileActiveRuns failed:', err instanceof Error ? err.message : err);
    });
}

main().catch(async (err: unknown) => {
  if (stopping) return;
  console.error('[nova-server] startup failed:', err instanceof Error ? err.message : 'unknown');
  try {
    await context?.close();
  } catch {
    // Preserve the startup failure status.
  }
  process.exit(1);
});
