import type { ExecResult } from '@stelaxis/plugin-sdk';
import type { AccountStore } from './accountStore.js';
import { buildAccountStatePathExpr, buildColabResolveSnippet, type WslHostKeepalive } from './wslHost.js';
import { runWslScript, shellQuote } from './wslTransport.js';

export interface ExecRunnerDeps {
  getDistro: () => string;
  getColabPath: () => string;
  getPythonPath: () => string;
  getProxyUrl?: () => string;
  keepalive: WslHostKeepalive;
  accounts: AccountStore;
}

export async function runDirectCell(
  deps: ExecRunnerDeps, sessionName: string, accountId: string, pythonCode: string,
  opts?: { timeoutSec?: number; signal?: AbortSignal; ignoreCancel?: boolean },
): Promise<ExecResult> {
  const distro = deps.getDistro();
  await deps.keepalive.ensure(distro);
  const rawTimeout = typeof opts?.timeoutSec === 'number' && Number.isFinite(opts.timeoutSec) ? opts.timeoutSec : 120;
  const timeoutSec = Math.max(15, Math.min(900, Math.round(rawTimeout)));
  const stateExpr = buildAccountStatePathExpr(accountId);
  const codeB64 = Buffer.from(pythonCode.replace(/\r\n/g, '\n'), 'utf8').toString('base64');

  const wslScript = `set -euo pipefail
${buildColabResolveSnippet(deps.getColabPath(), deps.getPythonPath(), deps.getProxyUrl?.())}
STATE=${stateExpr}
TMP_PY=$(mktemp /tmp/stelaxis_cell_XXXXXX.py)
trap 'rm -f "$TMP_PY"' EXIT
echo ${shellQuote(codeB64)} | base64 -d > "$TMP_PY"
if [ -f "$STATE" ]; then
"$STELAXIS_COLAB" --config "$STATE" exec -s ${shellQuote(sessionName)} --timeout ${timeoutSec} -f "$TMP_PY"
else
"$STELAXIS_COLAB" exec -s ${shellQuote(sessionName)} --timeout ${timeoutSec} -f "$TMP_PY"
fi`;

  return deps.accounts.slotLock.acquireRead(async () => {
    if (deps.accounts.isOAuthInProgress() || deps.accounts.getActiveAccountId() !== accountId) {
      throw new Error('活跃账号已变化，未执行远端命令');
    }
    const r = await runWslScript(distro, wslScript, {
      timeoutMs: (timeoutSec + 30) * 1000,
      signal: opts?.ignoreCancel ? undefined : opts?.signal,
    });
    return {
      ok: r.ok,
      exitCode: r.exitCode,
      stdout: r.stdout,
      stderr: r.stderr,
      error: r.ok ? undefined : r.stderr || r.stdout || 'colab exec failed',
    };
  });
}
