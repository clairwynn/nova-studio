#!/usr/bin/env node
/**
 * Nova Studio 2.0 standalone local CLI control client (`nova-ctl.mjs`).
 * Reads the runtime Bearer token from `control-token.json` (dev repo or NSIS LOCALAPPDATA)
 * and outputs 1-line JSON.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function resolveTokenFile() {
  if (process.env.NOVA_DATA_DIR) {
    return path.join(path.resolve(process.env.NOVA_DATA_DIR), 'control-token.json');
  }
  const candidates = [path.join(path.resolve(__dirname, '..', 'data'), 'control-token.json')];
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'NovaStudio', 'data', 'control-token.json'));
  }
  // Prefer a token file whose recorded PID is actually alive
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof meta.token === 'string' && meta.token && isPidAlive(meta.pid)) return file;
    } catch {
      // ignore corrupted candidate
    }
  }
  return candidates.find((f) => fs.existsSync(f)) || candidates[0];
}

const READ_CMDS = new Set(['status', 'accounts', 'sessions', 'usage']);
const WRITE_CMDS = new Set([
  'refresh',
  'start',
  'stop',
  'extend',
  'set-auto-stop',
  'cancel-auto-stop',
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
            'Usage: node scripts/nova-ctl.mjs <status|accounts|sessions|usage|refresh|start|stop|extend|set-auto-stop|cancel-auto-stop|forward|close-forward|switch-account|exec|cancel> [jsonPayload]',
        },
      }),
    );
    process.exit(1);
  }
  const tokenFile = resolveTokenFile();
  if (!fs.existsSync(tokenFile)) {
    console.log(JSON.stringify({ ok: false, error: { code: 'not_running', message: 'Nova Studio 未运行' } }));
    process.exit(1);
  }
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
  } catch (err) {
    console.log(
      JSON.stringify({
        ok: false,
        error: { code: 'invalid_token_file', message: `无法解析控制令牌文件：${err.message}` },
      }),
    );
    process.exit(1);
  }
  const method = READ_CMDS.has(cmd) ? 'GET' : 'POST';
  let payload;
  if (method === 'POST') {
    if (jsonArg) {
      try {
        payload = JSON.parse(jsonArg);
      } catch (err) {
        console.log(
          JSON.stringify({
            ok: false,
            error: { code: 'invalid_json', message: `无效的 JSON 参数：${err.message}` },
          }),
        );
        process.exit(1);
      }
    } else {
      payload = {};
    }
  }

  const timeoutMs = cmd === 'exec' || cmd === 'start' ? 600_000 : 45_000;
  const res = await fetch(`http://127.0.0.1:${meta.port || 8675}/api/control/${cmd}`, {
    method,
    signal: AbortSignal.timeout(timeoutMs),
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
