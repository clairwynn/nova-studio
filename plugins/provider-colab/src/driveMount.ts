import { spawn } from 'node:child_process';
import path from 'node:path';
import type { InteractiveAuthHooks, MountStorageResult } from '@nova/plugin-sdk';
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
  keepalive: WslHostKeepalive;
  execRunner: ColabExecRunner;
  hooks: InteractiveAuthHooks;
  timeoutMs?: number;
}): Promise<MountStorageResult> {
  await opts.keepalive.ensure(opts.distro);
  const scriptWsl = winPathToWsl(path.join(opts.pluginRootDir, 'scripts', 'nova_drive_mount.py'));
  const stateExpr = buildAccountStatePathExpr(opts.accountId);
  const cmd = `${buildColabResolveSnippet(opts.colabPath, opts.pythonPath)}
STATE=${stateExpr}
if [ -f "$STATE" ]; then
  exec "$NOVA_PY" -u -P ${shellQuote(scriptWsl)} --config "$STATE" drivemount -s ${shellQuote(opts.sessionName)}
else
  exec "$NOVA_PY" -u -P ${shellQuote(scriptWsl)} drivemount -s ${shellQuote(opts.sessionName)}
fi`;
  const b64 = Buffer.from(cmd, 'utf8').toString('base64');
  const maxWaitMs = opts.timeoutMs ?? 600_000;

  const runAttempt = (): Promise<MountStorageResult> =>
    new Promise((resolve) => {
      const child = spawn(
        'wsl.exe',
        ['-d', opts.distro, '--', 'bash', '-lc', `source <(echo ${b64} | base64 -d)`],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, WSL_UTF8: '1' } },
      );

      let combined = '';
      let authEmitted = false;
      let settled = false;

      const finish = (res: MountStorageResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.hooks.signal?.removeEventListener('abort', onAbort);
        resolve(res);
      };

      const cancelChild = () => {
        try {
          child.stdin?.write('cancel\n');
          child.stdin?.end();
        } catch {
          // ignore
        }
        setTimeout(() => {
          try {
            child.kill();
          } catch {
            // ignore
          }
        }, 1_500);
      };

      const onAbort = () => {
        cancelChild();
        finish({ ok: false, mountPath: '/content/drive', error: 'Drive 挂载已取消' });
      };
      opts.hooks.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        cancelChild();
        finish({
          ok: false,
          mountPath: '/content/drive',
          error: `Google Drive 挂载等待超时（${Math.round(maxWaitMs / 60_000)} 分钟未完成授权）`,
        });
      }, maxWaitMs);

      const onChunk = (buf: Buffer) => {
        const text = buf.toString('utf8');
        if (combined.length < 128_000) combined += text;
        for (const raw of stripAnsi(text).split(/\r?\n/)) {
          const clean = raw.trim();
          if (!clean) continue;
          opts.hooks.onLog(clean);
          if (!authEmitted) {
            const consentLine = clean.match(/\[nova-studio\] drive consent:\s*(https:\/\/\S+)/);
            const fallbackUrl = clean.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/);
            const url = consentLine?.[1] ?? fallbackUrl?.[0];
            if (url) {
              authEmitted = true;
              opts.hooks.onAuthUrl(url, opts.accountEmail);
              opts.hooks
                .waitForConfirm()
                .then(() => {
                  child.stdin?.write('continue\n');
                })
                .catch(() => onAbort());
            }
          }
        }
      };

      child.stdout?.on('data', onChunk);
      child.stderr?.on('data', onChunk);
      child.on('close', (code) => {
        const cleanAll = stripAnsi(combined);
        const failedMarker = /\[nova-studio\] drive consent (not handed over|failed)|\[nova-studio\] drive mount cancelled/i.test(cleanAll);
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

  const res = await runAttempt();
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
        if len(parts) >= 3 and parts[1] == "/content/drive" and "drive" in parts[2].lower():
            ok = True
            break
ok = ok and os.path.isdir("/content/drive/MyDrive")
print("NOVA_DRIVE_OK" if ok else "NOVA_DRIVE_MISSING")`,
    { timeoutSec: 30 },
  );
  if (verify.ok && verify.stdout.includes('NOVA_DRIVE_OK')) {
    return { ok: true, mountPath: '/content/drive' };
  }
  return { ok: false, mountPath: '/content/drive', error: 'Drive 挂载点核验失败（/content/drive/MyDrive 不可访问）' };
}
