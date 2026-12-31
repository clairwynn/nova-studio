import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertAccountId } from './validators.js';

export {
  buildRemoteSha256VerifyCmd,
  CHUNK_SIZE_BYTES,
  downloadFileSmart,
  sha256File,
  uploadFileSmart,
} from './wslTransfer.js';

export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function winPathToWsl(winPath: string): string {
  const stripped = winPath.replace(/^\\\\\?\\/, '');
  const uncWsl = stripped.match(/^\\\\(?:wsl\.localhost|wsl\$)\\[^\\]+(?:\\(.*))?$/i);
  if (uncWsl) {
    return `/${(uncWsl[1] ?? '').replace(/\\/g, '/')}`;
  }
  if (stripped.startsWith('/') && !stripped.startsWith('//')) {
    return stripped;
  }
  const resolved = path.resolve(stripped);
  const m = resolved.match(/^([A-Za-z]):\\(.*)$/);
  if (!m) return resolved.replace(/\\/g, '/');
  return `/mnt/${m[1]!.toLowerCase()}/${m[2]!.replace(/\\/g, '/')}`;
}

export function stripAnsi(text: string): string {
  return text.replace(/\x1B\[[0-9;]*[A-Za-z]/g, '');
}

export function formatDriveMountError(rawOutput: string, accountEmail?: string): string {
  const clean = stripAnsi(rawOutput).trim();
  if (/400|credential propagation|xsrf/i.test(clean)) {
    const who = accountEmail ? `（当前 Colab 账号：${accountEmail}）` : '';
    return `Google Drive 凭据授权未通过${who}，请确认浏览器已用同一账号完成授权跳转后再点确认。\n原始信息：${clean.slice(-300)}`;
  }
  return clean.slice(-400) || 'Google Drive 挂载失败';
}

export { superviseWslCommand } from './wslCommandSupervisor.js';

export function runWslScript(
  distro: string,
  script: string,
  opts?: { timeoutMs?: number; signal?: AbortSignal; supervise?: boolean; onOutput?: (chunk: string) => void },
): Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string }> {
  if (opts?.signal?.aborted) {
    return Promise.resolve({ ok: false, exitCode: -1, stdout: '', stderr: '操作已取消' });
  }
  const normalized = script.replace(/\r\n/g, '\n');
  const useStdin = !opts?.supervise && Buffer.byteLength(normalized, 'utf8') > 6000;
  const args = useStdin
    ? ['-d', distro, '--', 'bash', '-ls']
    : ['-d', distro, '--', 'bash', '-lc', `source <(echo ${Buffer.from(normalized, 'utf8').toString('base64')} | base64 -d)`];

  return new Promise((resolve) => {
    const child = spawn('wsl.exe', args, {
      windowsHide: true,
      stdio: [useStdin || opts?.supervise ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: { ...process.env, WSL_UTF8: '1' },
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let cancelFailsafe: ReturnType<typeof setTimeout> | undefined;

    const finish = (ok: boolean, exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      clearTimeout(cancelFailsafe);
      opts?.signal?.removeEventListener('abort', onAbort);
      resolve({ ok, exitCode, stdout: stdout.trim(), stderr: stderr.trim() });
    };

    function killHost() {
      try { child.kill(); } catch { /* Host process already exited. */ }
      finish(false, -1);
    }
    const onAbort = () => {
      if (opts?.supervise) {
        child.stdin?.end();
        // The inner supervisor owns the process group, with a ten-second
        // TERM grace period. Keep the host alive long enough to confirm exit.
        cancelFailsafe ??= setTimeout(killHost, 12_000);
        return;
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(false, -1);
    };
    opts?.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = opts?.timeoutMs
      ? setTimeout(() => {
          stderr += `\nWSL command timed out after ${opts.timeoutMs}ms`;
          onAbort();
        }, opts.timeoutMs)
      : null;

    child.stdout?.on('data', (d: Buffer) => {
      const chunk = d.toString('utf8');
      if (stdout.length < 256_000) stdout += chunk;
      opts?.onOutput?.(chunk);
    });
    child.stderr?.on('data', (d: Buffer) => {
      const chunk = d.toString('utf8');
      // Allocation phase markers are emitted before CLI output; preserve the prefix.
      if (stderr.length < 256_000) stderr += chunk;
      opts?.onOutput?.(chunk);
    });
    child.on('error', (err) => {
      stderr += err.message;
      finish(false, -1);
    });
    child.on('close', (code) => finish(code === 0, code));

    child.stdin?.on('error', () => {});
    if (opts?.signal?.aborted) onAbort();
    if (useStdin && child.stdin && !child.stdin.destroyed) {
      child.stdin.write(normalized);
      child.stdin.end();
    }
  });
}

export function buildColabCmdSnippet(
  sessionName: string,
  accountId?: string,
  colabPath?: string,
  proxyUrl?: string,
): string {
  const safeSess = shellQuote(sessionName);
  const accLine = accountId
    ? `CFG="\${XDG_DATA_HOME:-$HOME/.local/share}/stelaxis-candidate31/accounts/${assertAccountId(accountId)}/sessions.json"`
    : `CFG="$(grep -rl -- ${safeSess} "\${XDG_DATA_HOME:-$HOME/.local/share}/stelaxis-candidate31/accounts" 2>/dev/null | head -n 1 || true)"`;
  const binLine = colabPath?.trim() ? `COLAB_BIN=${shellQuote(colabPath.trim())}` : `COLAB_BIN="$(command -v colab)"`;
  const proxyLine = proxyUrl?.trim()
    ? `STELAXIS_PROXY=${shellQuote(proxyUrl.trim())}\nexport HTTP_PROXY="$STELAXIS_PROXY" HTTPS_PROXY="$STELAXIS_PROXY" ALL_PROXY="$STELAXIS_PROXY" http_proxy="$STELAXIS_PROXY" https_proxy="$STELAXIS_PROXY" all_proxy="$STELAXIS_PROXY"`
    : '';
  return `
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
${proxyLine}
${binLine}
${accLine}
if [ -n "$CFG" ] && [ -f "$CFG" ]; then
  COLAB_CMD=("$COLAB_BIN" --config "$CFG")
else
  COLAB_CMD=("$COLAB_BIN")
fi
`.trim();
}

import { DATASET_ARCHIVE } from './datasetArchive.js';

export async function packDirToPaxTar(
  distro: string,
  localDir: string,
  outTarPath: string,
  signal?: AbortSignal,
  datasetOnly = false,
  captionExt = 'txt',
): Promise<void> {
  if(datasetOnly&&!/^[a-zA-Z0-9_-]{1,32}$/.test(captionExt))throw new Error('非法标注扩展名');
  const realDir = fs.realpathSync(localDir);
  const wslDir = winPathToWsl(realDir);
  const wslOut = winPathToWsl(outTarPath);
  const r = await runWslScript(
    distro,
    datasetOnly ? `set -euo pipefail\npython3 -I -B - ${shellQuote(wslDir)} ${shellQuote(wslOut)} ${shellQuote(captionExt)} <<'STELAXIS_DATA'\n${DATASET_ARCHIVE}\nSTELAXIS_DATA\n` :
    `set -euo pipefail\ntar --format=pax -chf ${shellQuote(wslOut)} --exclude='.thumbs' --exclude='.DS_Store' -C ${shellQuote(wslDir)} .`,
    { timeoutMs: 300_000, signal },
  );
  if (!r.ok) throw new Error(`打包目录失败：${r.stderr || r.stdout}`);
}

export async function extractPaxTarToDir(
  distro: string,
  tarPath: string,
  destDir: string,
  signal?: AbortSignal,
): Promise<{ fileCount: number }> {
  fs.mkdirSync(destDir, { recursive: true });
  const wslTar = winPathToWsl(tarPath);
  const wslDest = winPathToWsl(destDir);
  const r = await runWslScript(
    distro,
    `set -euo pipefail
FILE_COUNT=$(tar -tvf ${shellQuote(wslTar)} | awk '/^[-h]/ {c++} END {print c+0}')
tar -xf ${shellQuote(wslTar)} -C ${shellQuote(wslDest)}
echo "STELAXIS_EXTRACTED_FILES:$FILE_COUNT"`,
    { timeoutMs: 300_000, signal },
  );
  if (!r.ok) throw new Error(`解包产物失败：${r.stderr || r.stdout}`);
  const m = r.stdout.match(/STELAXIS_EXTRACTED_FILES:(\d+)/);
  return { fileCount: m ? Number(m[1]) : 0 };
}
