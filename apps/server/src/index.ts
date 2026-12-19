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
  const reconciled = await ctx.runs.reconcileActiveRuns();
  if (reconciled.reattached > 0 || reconciled.orphaned > 0) {
    console.log(`[nova-server] reconciled active runs: reattached=${reconciled.reattached}, orphaned=${reconciled.orphaned}`);
  }

  await ctx.app.listen({ host, port });
  console.log(`[nova-server] Nova Studio 2.0 listening on http://${host}:${port}`);

  const shutdown = async () => {
    console.log('[nova-server] shutting down gracefully...');
    await ctx.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[nova-server] fatal startup error:', err);
  process.exit(1);
});
