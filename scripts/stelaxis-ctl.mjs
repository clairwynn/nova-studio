#!/usr/bin/env node
/**
 * Stelaxis standalone local CLI control client (`stelaxis-ctl.mjs`).
 * Reads the runtime Bearer token from `control-token.json` (dev repo or NSIS LOCALAPPDATA)
 * and outputs 1-line JSON.
 */
import { publicControlError, requestControl } from './lib/control-target.mjs';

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
            'Usage: node scripts/stelaxis-ctl.mjs <status|accounts|sessions|usage|refresh|start|stop|extend|set-auto-stop|cancel-auto-stop|forward|close-forward|switch-account|exec|cancel> [jsonPayload]',
        },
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
      } catch {
        console.log(
          JSON.stringify({
            ok: false,
            error: { code: 'invalid_json', message: '无效的 JSON 参数' },
          }),
        );
        process.exit(1);
      }
    } else {
      payload = {};
    }
  }

  const timeoutMs = cmd === 'exec' || cmd === 'start' ? 600_000 : 45_000;
  const res = await requestControl(cmd, { method, body: payload, timeoutMs });
  console.log(res.text);
  process.exit(res.ok ? 0 : 1);
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, error: publicControlError(err) }));
  process.exit(1);
});
