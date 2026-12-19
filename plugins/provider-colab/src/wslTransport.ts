import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { InteractiveAuthHooks, MountStorageResult } from '@nova/plugin-sdk';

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
  const resolved = path.resolve(winPath);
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

export function runWslScript(
  distro: string,
  script: string,
  opts?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string }> {
  const normalized = script.replace(/\r\n/g, '\n');
  const useStdin = Buffer.byteLength(normalized, 'utf8') > 6000;
  const args = useStdin
    ? ['-d', distro, '--', 'bash', '-s']
    : ['-d', distro, '--', 'bash', '-lc', `source <(echo ${Buffer.from(normalized, 'utf8').toString('base64')} | base64 -d)`];

  return new Promise((resolve) => {
    const child = spawn('wsl.exe', args, {
      windowsHide: true,
      stdio: [useStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (ok: boolean, exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
      resolve({ ok, exitCode, stdout: stdout.trim(), stderr: stderr.trim() });
    };

    const onAbort = () => {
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
          try {
            child.kill();
          } catch {
            // ignore
          }
          stderr += `\nWSL command timed out after ${opts.timeoutMs}ms`;
          finish(false, -1);
        }, opts.timeoutMs)
      : null;

    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < 256_000) stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 256_000) stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      stderr += err.message;
      finish(false, -1);
    });
    child.on('close', (code) => finish(code === 0, code));

    if (useStdin && child.stdin) {
      child.stdin.write(normalized);
      child.stdin.end();
    }
  });
}

export function buildColabCmdSnippet(sessionName: string, accountId?: string, colabPath?: string): string {
  const safeSess = shellQuote(sessionName);
  const accLine = accountId
    ? `CFG="\${XDG_DATA_HOME:-$HOME/.local/share}/nova-studio/accounts/${accountId}/sessions.json"`
    : `CFG="$(grep -rl -- ${safeSess} "\${XDG_DATA_HOME:-$HOME/.local/share}/nova-studio/accounts" 2>/dev/null | head -n 1 || true)"`;
  const binLine = colabPath?.trim() ? `COLAB_BIN=${shellQuote(colabPath.trim())}` : `COLAB_BIN="$(command -v colab)"`;
  return `
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
${binLine}
${accLine}
if [ -n "$CFG" ] && [ -f "$CFG" ]; then
  COLAB_CMD=("$COLAB_BIN" --config "$CFG")
else
  COLAB_CMD=("$COLAB_BIN")
fi
`.trim();
}

export async function mountDriveInteractive(opts: {
  distro: string;
  sessionName: string;
  accountId?: string;
  accountEmail?: string;
  timeoutMs?: number;
  hooks: InteractiveAuthHooks;
}): Promise<MountStorageResult> {
  const header = buildColabCmdSnippet(opts.sessionName, opts.accountId);
  const script = `${header}\nBROWSER=true DISPLAY= setsid -w "\${COLAB_CMD[@]}" drivemount ${shellQuote(opts.sessionName)}`;
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  const maxWaitMs = opts.timeoutMs ?? 600_000; // 10 minutes default guard

  return new Promise((resolve) => {
    const child = spawn(
      'wsl.exe',
      ['-d', opts.distro, '--', 'bash', '-lc', `source <(echo ${b64} | base64 -d)`],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );

    let combined = '';
    let authEmitted = false;
    let settled = false;

    const finish = (result: MountStorageResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      opts.hooks.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const killChild = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    };

    const onAbort = () => {
      killChild();
      finish({ ok: false, mountPath: '/content/drive', error: 'Drive 挂载已取消' });
    };
    opts.hooks.signal?.addEventListener('abort', onAbort, { once: true });

    const wallTimer = setTimeout(() => {
      killChild();
      finish({
        ok: false,
        mountPath: '/content/drive',
        error: `Google Drive 挂载等待超时（${Math.round(maxWaitMs / 60_000)} 分钟未完成授权）`,
      });
    }, maxWaitMs);

    const onChunk = (buf: Buffer) => {
      const text = buf.toString('utf8');
      if (combined.length < 128_000) combined += text;
      const clean = stripAnsi(text).trim();
      if (clean) opts.hooks.onLog(clean);

      if (!authEmitted) {
        const urlMatch = stripAnsi(combined).match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/);
        if (urlMatch) {
          authEmitted = true;
          opts.hooks.onAuthUrl(urlMatch[0], opts.accountEmail);
          opts.hooks
            .waitForConfirm()
            .then(() => {
              child.stdin?.write('\n');
            })
            .catch(() => onAbort());
        }
      }
    };

    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);
    child.on('close', (code) => {
      if (code === 0 && !/error|failed|400/i.test(stripAnsi(combined))) {
        finish({ ok: true, mountPath: '/content/drive' });
      } else {
        finish({
          ok: false,
          mountPath: '/content/drive',
          error: formatDriveMountError(combined, opts.accountEmail),
        });
      }
    });
  });
}

export async function packDirToPaxTar(distro: string, localDir: string, outTarPath: string): Promise<void> {
  const realDir = fs.realpathSync(localDir);
  const wslDir = winPathToWsl(realDir);
  const wslOut = winPathToWsl(outTarPath);
  const r = await runWslScript(
    distro,
    `set -euo pipefail\ntar --format=pax -chf ${shellQuote(wslOut)} --exclude='.thumbs' --exclude='.DS_Store' -C ${shellQuote(wslDir)} .`,
    { timeoutMs: 300_000 },
  );
  if (!r.ok) throw new Error(`打包目录失败：${r.stderr || r.stdout}`);
}

export async function extractPaxTarToDir(
  distro: string,
  tarPath: string,
  destDir: string,
): Promise<{ fileCount: number }> {
  fs.mkdirSync(destDir, { recursive: true });
  const wslTar = winPathToWsl(tarPath);
  const wslDest = winPathToWsl(destDir);
  const r = await runWslScript(
    distro,
    `set -euo pipefail
FILE_COUNT=$(tar -tvf ${shellQuote(wslTar)} | awk '/^[-h]/ {c++} END {print c+0}')
tar -xf ${shellQuote(wslTar)} -C ${shellQuote(wslDest)}
echo "NOVA_EXTRACTED_FILES:$FILE_COUNT"`,
    { timeoutMs: 300_000 },
  );
  if (!r.ok) throw new Error(`解包产物失败：${r.stderr || r.stdout}`);
  const m = r.stdout.match(/NOVA_EXTRACTED_FILES:(\d+)/);
  return { fileCount: m ? Number(m[1]) : 0 };
}
