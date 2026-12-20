import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNovaServer } from './app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = process.env.NOVA_ROOT_DIR
  ? path.resolve(process.env.NOVA_ROOT_DIR)
  : path.resolve(__dirname, '..', '..', '..');
const dataDir = process.env.NOVA_DATA_DIR
  ? path.resolve(process.env.NOVA_DATA_DIR)
  : path.join(rootDir, 'data');
const port = Number(process.env.NOVA_PORT || process.env.PORT || 8675);
const host = process.env.NOVA_HOST || '127.0.0.1';

async function main(): Promise<void> {
  const ctx = await createNovaServer({ rootDir, dataDir });
  await ctx.plugins.discoverAndLoadAll();

  await ctx.app.listen({ host, port });
  const boundAddr = ctx.app.server.address();
  const actualPort = boundAddr && typeof boundAddr === 'object' ? boundAddr.port : port;
  ctx.publishControlToken(actualPort);
  console.log(`[nova-server] Nova Studio 2.0 listening on http://${host}:${actualPort}`);

  // Run reconciliation asynchronously so slow/offline WSL probes never block HTTP readiness
  void ctx.runs
    .reconcileActiveRuns({ isPluginDisabled: (id) => ctx.plugins.isPluginDisabled(id) })
    .then((reconciled) => {
      if (reconciled.reattached > 0 || reconciled.orphaned > 0 || reconciled.deferred > 0) {
        console.log(
          `[nova-server] reconciled active runs: reattached=${reconciled.reattached}, deferred=${reconciled.deferred}, orphaned=${reconciled.orphaned}`,
        );
      }
    })
    .catch((err) => {
      console.warn('[nova-server] reconcileActiveRuns failed:', err instanceof Error ? err.message : err);
    });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[nova-server] shutting down gracefully...');
    const failsafe = setTimeout(() => process.exit(1), 4000);
    failsafe.unref();
    try {
      await ctx.close();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  if (process.env.NOVA_SHUTDOWN_ON_STDIN_EOF === '1') {
    process.stdin.resume();
    process.stdin.on('end', () => void shutdown());
    process.stdin.on('close', () => void shutdown());
    process.stdin.on('error', () => void shutdown());
  }
}

main().catch((err) => {
  console.error('[nova-server] fatal startup error:', err);
  process.exit(1);
});
