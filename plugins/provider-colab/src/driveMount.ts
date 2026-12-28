import { spawn } from 'node:child_process';
import path from 'node:path';
import type { InteractiveAuthHooks, MountStorageResult } from '@stelaxis/plugin-sdk';
import type { SlotLock } from './accountStore.js';
import type { ColabExecRunner } from './execRunner.js';
import { buildAccountStatePathExpr, buildColabResolveSnippet, type WslHostKeepalive } from './wslHost.js';
import { formatDriveMountError, shellQuote, stripAnsi, winPathToWsl } from './wslTransport.js';

export async function mountDriveNative(opts: {
  distro: string;
  pluginRootDir: string;
  sessionName: string;
  accountId: string;
  accountEmail?: string;
  colabPath?: string;
  pythonPath?: string;
  proxyUrl?: string;
  slotLock?: SlotLock;
  keepalive: WslHostKeepalive;
  execRunner: ColabExecRunner;
  hooks: InteractiveAuthHooks;
  timeoutMs?: number;
}): Promise<MountStorageResult & { cancelled?: boolean }> {
  if (opts.hooks.signal?.aborted) {
    return { ok: false, cancelled: true, mountPath: '/content/drive', error: 'Drive 挂载已取消' };
  }
  await opts.keepalive.ensure(opts.distro);
  const scriptWsl = winPathToWsl(path.join(opts.pluginRootDir, 'scripts', 'stelaxis_drive_mount.py'));
  const stateExpr = buildAccountStatePathExpr(opts.accountId);
  const cmd = `${buildColabResolveSnippet(opts.colabPath, opts.pythonPath, opts.proxyUrl)}
if [ -z "$STELAXIS_PY" ]; then
  echo "[stelaxis] colab python not found" >&2
  exit 1
fi
export PYTHONSAFEPATH=1
STATE=${stateExpr}
if [ -f "$STATE" ]; then
  exec "$STELAXIS_PY" -u ${shellQuote(scriptWsl)} --config "$STATE" drivemount -s ${shellQuote(opts.sessionName)}
else
  exec "$STELAXIS_PY" -u ${shellQuote(scriptWsl)} drivemount -s ${shellQuote(opts.sessionName)}
fi`;
  const b64 = Buffer.from(cmd, 'utf8').toString('base64');
  const maxWaitMs = opts.timeoutMs ?? 600_000;

  const runAttempt = (): Promise<MountStorageResult & { cancelled?: boolean }> =>
    new Promise((resolve) => {
      if (opts.hooks.signal?.aborted) {
        return resolve({ ok: false, cancelled: true, mountPath: '/content/drive', error: 'Drive 挂载已取消' });
      }
      const child = spawn(
        'wsl.exe',
        ['-d', opts.distro, '--', 'bash', '-lc', `source <(echo ${b64} | base64 -d)`],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, WSL_UTF8: '1' } },
      );
      child.stdin?.on('error', () => {});

      let combined = '';
      let stdoutBuf = '';
      let stderrBuf = '';
      let authEmitted = false;
      let cancelledByUser = false;
      let settled = false;

      const finish = (res: MountStorageResult & { cancelled?: boolean }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.hooks.signal?.removeEventListener('abort', onAbort);
        resolve(res);
      };

      const cancelChild = (finalRes: MountStorageResult & { cancelled?: boolean }) => {
        try {
          if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
            child.stdin.write('cancel\n');
            child.stdin.end();
          }
        } catch {
          // ignore
        }
        const killTimer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // ignore
          }
          finish(finalRes);
        }, 1_500);
        child.once('close', () => {
          clearTimeout(killTimer);
          finish(finalRes);
        });
      };

      const onAbort = () => {
        cancelledByUser = true;
        cancelChild({ ok: false, cancelled: true, mountPath: '/content/drive', error: 'Drive 挂载已取消' });
      };
      opts.hooks.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        cancelChild({
          ok: false,
          mountPath: '/content/drive',
          error: `Google Drive 挂载等待超时（${Math.round(maxWaitMs / 60_000)} 分钟未完成授权）`,
        });
      }, maxWaitMs);

      const handleLine = (raw: string) => {
        const clean = stripAnsi(raw).trim();
        if (!clean) return;
        opts.hooks.onLog(clean);
        if (!authEmitted) {
          const consentLine = clean.match(/\[stelaxis\] drive consent:\s*(https:\/\/\S+)/);
          const fallbackUrl = clean.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/);
          const url = consentLine?.[1] ?? fallbackUrl?.[0];
          if (url) {
            authEmitted = true;
            opts.hooks.onAuthUrl(url, opts.accountEmail);
            opts.hooks
              .waitForConfirm()
              .then(() => {
                if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
                  child.stdin.write('continue\n');
                }
              })
              .catch(() => onAbort());
          }
        }
      };

      const makeChunkHandler = (isStderr: boolean) => (buf: Buffer) => {
        const text = buf.toString('utf8');
        if (combined.length < 128_000) combined += text;
        let lineBuf = (isStderr ? stderrBuf : stdoutBuf) + text;
        let nlIdx: number;
        while ((nlIdx = lineBuf.indexOf('\n')) !== -1) {
          const line = lineBuf.slice(0, nlIdx);
          lineBuf = lineBuf.slice(nlIdx + 1);
          handleLine(line);
        }
        if (isStderr) stderrBuf = lineBuf;
        else stdoutBuf = lineBuf;
      };

      child.stdout?.on('data', makeChunkHandler(false));
      child.stderr?.on('data', makeChunkHandler(true));
      child.on('error', (err) => {
        finish({ ok: false, mountPath: '/content/drive', error: `启动 WSL Drive 挂载进程失败：${err.message}` });
      });
      child.on('close', (code) => {
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        if (stderrBuf.trim()) handleLine(stderrBuf);
        if (cancelledByUser) {
          finish({ ok: false, cancelled: true, mountPath: '/content/drive', error: 'Drive 挂载已取消' });
          return;
        }
        const cleanAll = stripAnsi(combined);
        const failedMarker = /\[stelaxis\] drive consent (not handed over|failed)|\[stelaxis\] drive mount cancelled/i.test(cleanAll);
        if (code === 0 && !failedMarker) {
          finish({ ok: true, mountPath: '/content/drive' });
        } else {
          finish({
            ok: false,
            mountPath: '/content/drive',
            error: formatDriveMountError(cleanAll, opts.accountEmail),
          });
        }
      });
    });

  const res = opts.slotLock ? await opts.slotLock.acquireRead(runAttempt) : await runAttempt();
  if (!res.ok) return res;

  // Verify mountpoint truly mounted via /proc/mounts
  const verify = await opts.execRunner.runDirectPython(
    opts.sessionName,
    opts.accountId,
    `import os
ok = False
with open("/proc/mounts") as f:
    for line in f:
        parts = line.split()
        if len(parts) >= 3 and parts[1] == "/content/drive" and ("drive" in parts[2].lower() or "fuse" in parts[2].lower()):
            ok = True
            break
ok = ok and os.path.isdir("/content/drive/MyDrive")
print("STELAXIS_DRIVE_OK" if ok else "STELAXIS_DRIVE_MISSING")`,
    { timeoutSec: 30, signal: opts.hooks.signal },
  );
  if (verify.ok && verify.stdout.includes('STELAXIS_DRIVE_OK')) {
    return { ok: true, mountPath: '/content/drive' };
  }
  return { ok: false, mountPath: '/content/drive', error: 'Drive 挂载点核验失败（/content/drive/MyDrive 不可访问）' };
}
