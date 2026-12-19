#!/usr/bin/env node
/**
 * Nova Studio 2.0 standalone local CLI control client (`nova-ctl.mjs`).
 * Reads the runtime Bearer token from `data/control-token.json` and outputs 1-line JSON.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.NOVA_DATA_DIR
  ? path.resolve(process.env.NOVA_DATA_DIR)
  : path.resolve(__dirname, '..', 'data');
const tokenFile = path.join(dataDir, 'control-token.json');

const READ_CMDS = new Set(['status', 'accounts', 'sessions', 'usage']);
const WRITE_CMDS = new Set([
  'refresh',
  'start',
  'stop',
  'extend',
  'set-auto-stop',
  'forward',
  'close-forward',
  'switch-account',
  'exec',
  'cancel',
]);

async function main() {
  const [cmd, jsonArg] = process.argv.slice(2);
  if (!cmd || (!READ_CMDS.has(cmd) && !WRITE_CMDS.has(cmd))) {
    console.log(
      JSON.stringify({
        ok: false,
        error: {
          code: 'usage',
          message:
            'Usage: node scripts/nova-ctl.mjs <status|accounts|sessions|usage|refresh|start|stop|extend|set-auto-stop|forward|close-forward|switch-account|exec|cancel> [jsonPayload]',
        },
      }),
    );
    process.exit(1);
  }
  if (!fs.existsSync(tokenFile)) {
    console.log(JSON.stringify({ ok: false, error: { code: 'not_running', message: 'Nova Studio 未运行' } }));
    process.exit(1);
  }
  const meta = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
  const method = READ_CMDS.has(cmd) ? 'GET' : 'POST';
  const payload = method === 'POST' ? (jsonArg ? JSON.parse(jsonArg) : {}) : undefined;

  const res = await fetch(`http://127.0.0.1:${meta.port || 8675}/api/control/${cmd}`, {
    method,
    headers: {
      Authorization: `Bearer ${meta.token}`,
      ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: payload !== undefined ? JSON.stringify(payload) : undefined,
  });
  const text = await res.text();
  console.log(text);
  process.exit(res.ok ? 0 : 1);
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, error: { code: 'connection_failed', message: err.message } }));
  process.exit(1);
});
