import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  defineServerPlugin,
  type ComputeProvider,
  type PluginContext,
} from '@nova/plugin-sdk';
import { ColabCtlClient } from './ctlClient.js';
import { grabColabRuntime } from './grabber.js';
import {
  downloadFileSmart,
  extractPaxTarToDir,
  mountDriveInteractive,
  packDirToPaxTar,
  runWslScript,
  shellQuote,
  uploadFileSmart,
  winPathToWsl,
} from './wslTransport.js';

export default defineServerPlugin({
  activate(ctx: PluginContext) {
    let lastPatchOkAt = 0;

    const getExe = (): string => {
      const configured = ctx.settings.get<string>('colabPlaygroundExe', '').trim();
      if (configured) return configured;
      return path.resolve(ctx.appDataRoot, '..', 'colab-playground', 'colab-playground-x86_64-pc-windows-msvc.exe');
    };
    const getDistro = (): string => ctx.settings.get<string>('wslDistro', 'Ubuntu-24.04').trim() || 'Ubuntu-24.04';

    const ctl = new ColabCtlClient(getExe);

    const ensureColabCliPatched = async (): Promise<{ ok: boolean; summary: string }> => {
      if (Date.now() - lastPatchOkAt < 120_000) {
        return { ok: true, summary: 'WSL 热补丁已验证（缓存有效）' };
      }
      const patchScript = path.join(ctx.rootDir, 'scripts', 'patch_colab_cli.py');
      const wslPatch = winPathToWsl(patchScript);
      const res = await runWslScript(
        getDistro(),
        `export PATH="$HOME/.local/bin:$PATH"
COLAB_BIN="$(command -v colab)"
PY_BIN="$(head -n 1 "$COLAB_BIN" | sed 's/^#!//')"
case "$PY_BIN" in
  "/usr/bin/env "*) PY_BIN="$(command -v "\${PY_BIN#/usr/bin/env }")" ;;
esac
"$PY_BIN" ${shellQuote(wslPatch)}`,
        { timeoutMs: 25_000 },
      );
      try {
        const parsed = JSON.parse(res.stdout.split(/\r?\n/).pop() || '{}') as {
          ok?: boolean;
          degraded?: boolean;
          results?: { name: string; status: string }[];
        };
        if (parsed.ok) {
          lastPatchOkAt = Date.now();
          return { ok: true, summary: 'WSL 3 项热补丁校验通过（wsclient V2 / exec / drive_xsrf）' };
        }
        if (parsed.degraded) {
          return {
            ok: false,
            summary: `警告：上游 google-colab-cli 代码已变动，部分热补丁未命中（${(parsed.results ?? []).map((r) => `${r.name}:${r.status}`).join(', ')}）`,
          };
        }
      } catch {
        // fall through
      }
      return { ok: false, summary: `WSL 热补丁校验失败：${res.stderr || res.stdout}` };
    };

    const provider: ComputeProvider = {
      id: ctx.pluginId,
      displayName: 'Google Colab (Colab Playground)',
      getOverview: (o) => ctl.getOverview(Boolean(o?.bypassCache)),
      switchAccount: async (accountId) => {
        // Put --yes BEFORE `--` so `--` terminates flags properly
        const res = await ctl.runCtl<{ id?: string; operation_id?: string }>(
          ['switch-account', '--yes', '--', accountId],
          20_000,
        );
        if (res.ok) {
          const opId = String(res.data?.id ?? res.data?.operation_id ?? '');
          if (opId) {
            const done = await ctl.waitOperation(opId, { getTimeoutMs: () => 30_000 });
            if (!done.ok) {
              return { ok: false, message: done.error?.message || '切换账号失败' };
            }
          }
          ctl.invalidateCache();
          ctx.events.emit({ type: 'compute.changed', providerId: ctx.pluginId });
        }
        return { ok: res.ok, message: res.ok ? `已切换至账号 ${accountId}` : res.error?.message || '切换账号失败' };
      },
      launchClient: () => ctl.launchClient(),
      checkHealth: async () => {
        const exe = getExe();
        const exeExists = Boolean(exe) && fs.existsSync(exe);
        const [ov, wslVer, patchRes] = await Promise.all([
          ctl.getOverview(true),
          runWslScript(getDistro(), 'export PATH="$HOME/.local/bin:$PATH"; command -v colab && colab version', {
            timeoutMs: 12_000,
          }),
          ensureColabCliPatched(),
        ]);
        const checks = [
          { id: 'exe', label: 'Colab Playground 客户端', ok: exeExists, detail: exeExists ? exe : `未找到：${exe}` },
          {
            id: 'ipc',
            label: 'Colab Playground IPC',
            ok: ov.connected && ov.canMutate,
            detail: ov.connected
              ? ov.canMutate
                ? `已连接（${ov.activeAccountEmail || ov.activeAccountId || '默认账号'}）`
                : '已连接但当前不可写'
              : ov.error?.message || '未连接',
          },
          {
            id: 'wsl',
            label: `WSL2 (${getDistro()}) colab CLI`,
            ok: wslVer.ok,
            detail: wslVer.ok ? wslVer.stdout.replace(/\n/g, ' · ') : wslVer.stderr || '不可用',
          },
          { id: 'patch', label: 'WSL 3 项热修复补丁', ok: patchRes.ok, detail: patchRes.summary },
        ];
        return { ok: checks.every((c) => c.ok), checks };
      },
      acquire: (req, onEvent, signal) => grabColabRuntime(ctl, ensureColabCliPatched, req, onEvent, signal),
      release: async (session) => {
        await ctl.stopRuntimeAndWait(session.name, session.accountId);
        ctx.events.emit({ type: 'compute.changed', providerId: ctx.pluginId });
      },
      extend: async (session) => {
        const args = ['extend', session.name, '--yes'];
        if (session.accountId) args.push('--account', session.accountId);
        const res = await ctl.runCtl<{ id?: string; operation_id?: string }>(args, 20_000);
        if (res.ok) {
          const opId = String(res.data?.id ?? res.data?.operation_id ?? '');
          if (opId) {
            const done = await ctl.waitOperation(opId, { getTimeoutMs: () => 30_000 });
            if (!done.ok) return { ok: false, message: done.error?.message || '续期失败' };
          }
        }
        return { ok: res.ok, message: res.error?.message };
      },
      exec: (session, script, opts) =>
        ctl.execScriptContent(session.name, script, {
          accountId: session.accountId,
          timeoutMs: opts?.timeoutMs,
          signal: opts?.signal,
          ignoreCancel: opts?.ignoreCancel,
        }),
      uploadFile: (session, localPath, remotePath, transfer) =>
        uploadFileSmart({
          distro: getDistro(),
          sessionName: session.name,
          accountId: session.accountId,
          localPath,
          remotePath,
          transfer,
          runRemoteBash: (s, t) =>
            ctl.execScriptContent(session.name, s, { accountId: session.accountId, timeoutMs: t }),
        }),
      downloadFile: (session, remotePath, localPath, transfer) =>
        downloadFileSmart({
          distro: getDistro(),
          sessionName: session.name,
          accountId: session.accountId,
          remotePath,
          localPath,
          transfer,
          runRemoteBash: (s, t) =>
            ctl.execScriptContent(session.name, s, { accountId: session.accountId, timeoutMs: t }),
        }),
      packAndUploadDir: async (session, localDir, remoteDir, transfer) => {
        const tmpTar = path.join(os.tmpdir(), `nova-dir-${Date.now()}.tar`);
        try {
          await packDirToPaxTar(getDistro(), localDir, tmpTar);
          const archiveBytes = fs.statSync(tmpTar).size;
          const remoteTar = `/content/_dir_${Date.now()}.tar`;
          await provider.uploadFile(session, tmpTar, remoteTar, transfer);
          const unpack = await provider.exec(
            session,
            `set -euo pipefail\nmkdir -p ${shellQuote(remoteDir)}\ntar -xf ${shellQuote(remoteTar)} -C ${shellQuote(remoteDir)}\nrm -f ${shellQuote(remoteTar)}\nfind ${shellQuote(remoteDir)} -type f | wc -l`,
            { timeoutMs: 180_000, signal: transfer?.signal },
          );
          if (!unpack.ok) throw new Error(unpack.error || unpack.stderr || '远端解压数据集失败');
          const fileCount = Number(unpack.stdout.trim().split(/\s+/).pop() || 0);
          return { fileCount, archiveBytes };
        } finally {
          fs.rmSync(tmpTar, { force: true });
        }
      },
      downloadAndExtractDir: async (session, remoteDir, localDir, transfer) => {
        const remoteTar = `/content/_out_${Date.now()}.tar`;
        const tmpTar = path.join(os.tmpdir(), `nova-out-${Date.now()}.tar`);
        try {
          const pack = await provider.exec(
            session,
            `set -euo pipefail\ntar --format=pax -cf ${shellQuote(remoteTar)} -C ${shellQuote(remoteDir)} .`,
            { timeoutMs: 300_000, signal: transfer?.signal },
          );
          if (!pack.ok) throw new Error(pack.error || '远端打包产物失败');
          await provider.downloadFile(session, remoteTar, tmpTar, transfer);
          const downloadedBytes = fs.statSync(tmpTar).size;
          const { fileCount } = await extractPaxTarToDir(getDistro(), tmpTar, localDir);
          await provider.exec(session, `rm -f ${shellQuote(remoteTar)}`, { timeoutMs: 30_000 }).catch(() => {});
          return { downloadedBytes, fileCount };
        } finally {
          fs.rmSync(tmpTar, { force: true });
        }
      },
      mountStorage: async (session, req, hooks) => {
        const maxAttempts = req.maxAttempts ?? 3;
        let lastErr = '';
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          hooks.onLog(attempt === 1 ? '[*] 正在挂载 Google Drive...' : `[*] 第 ${attempt}/${maxAttempts} 次原地重试挂载 Drive...`);
          const res = await mountDriveInteractive({
            distro: getDistro(),
            sessionName: session.name,
            accountId: session.accountId,
            accountEmail: session.accountEmail,
            hooks,
          });
          if (res.ok) {
            const verify = await provider.exec(
              session,
              'mountpoint -q /content/drive && test -d /content/drive/MyDrive',
              { timeoutMs: 30_000 },
            );
            if (verify.ok) return { ok: true, mountPath: '/content/drive' };
            lastErr = 'Drive 挂载点校验失败（/content/drive/MyDrive 不可访问）';
          } else {
            lastErr = res.error || 'Drive 挂载失败';
          }
          hooks.onLog(`[!] 第 ${attempt}/${maxAttempts} 次挂载未成功：${lastErr}`);
        }
        return { ok: false, mountPath: '/content/drive', error: lastErr };
      },
      openPortForward: async (session, remotePort, localPort) => {
        const args = ['forward', session.name, '--port', String(remotePort), '--local-port', String(localPort), '--yes'];
        if (session.accountId) args.push('--account', session.accountId);
        const res = await ctl.runCtl<{ id?: string; operation_id?: string }>(args, 25_000);
        if (!res.ok) throw new Error(res.error?.message || `开启端口转发 ${localPort} 失败`);
        const opId = String(res.data?.id ?? res.data?.operation_id ?? '');
        if (opId) {
          const done = await ctl.waitOperation(opId, { getTimeoutMs: () => 45_000 });
          if (!done.ok) throw new Error(done.error?.message || `端口转发 ${localPort} 建立失败`);
        }
        ctl.invalidateCache();
        ctx.events.emit({ type: 'compute.changed', providerId: ctx.pluginId });
        return { localPort, remotePort, sessionName: session.name, url: `http://127.0.0.1:${localPort}` };
      },
      closePortForward: async (localPort) => {
        const res = await ctl.runCtl<{ id?: string; operation_id?: string }>(
          ['close-forward', String(localPort), '--yes'],
          15_000,
        );
        if (res.ok) {
          const opId = String(res.data?.id ?? res.data?.operation_id ?? '');
          if (opId) {
            await ctl.waitOperation(opId, { getTimeoutMs: () => 20_000 });
          }
        }
        ctl.invalidateCache();
        ctx.events.emit({ type: 'compute.changed', providerId: ctx.pluginId });
      },
    };

    ctx.registry.registerComputeProvider(provider);

    // Expose plugin REST routes
    ctx.registerRoute({
      method: 'GET',
      path: '/overview',
      handler: async (req) => ({ body: await provider.getOverview({ bypassCache: req.query.fresh === '1' }) }),
    });
    ctx.registerRoute({
      method: 'GET',
      path: '/health',
      handler: async () => ({ body: await provider.checkHealth!() }),
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/launch-client',
      handler: async () => ({ body: await provider.launchClient!() }),
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/switch-account',
      handler: async (req) => {
        const body = (req.body ?? {}) as { accountId?: string };
        if (!body.accountId) return { status: 400, body: { ok: false, error: '缺少 accountId' } };
        return { body: await provider.switchAccount!(body.accountId) };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/stop',
      handler: async (req) => {
        const body = (req.body ?? {}) as { sessionName?: string; accountId?: string };
        if (!body.sessionName) return { status: 400, body: { ok: false, error: '缺少 sessionName' } };
        await provider.release({
          id: body.sessionName,
          name: body.sessionName,
          providerId: ctx.pluginId,
          accountId: body.accountId,
          hardware: 'GPU',
          status: 'running',
        });
        return { body: { ok: true } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/extend',
      handler: async (req) => {
        const body = (req.body ?? {}) as { sessionName?: string; accountId?: string };
        if (!body.sessionName) return { status: 400, body: { ok: false, error: '缺少 sessionName' } };
        return {
          body: await provider.extend({
            id: body.sessionName,
            name: body.sessionName,
            providerId: ctx.pluginId,
            accountId: body.accountId,
            hardware: 'GPU',
            status: 'running',
          }),
        };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/close-forward',
      handler: async (req) => {
        const body = (req.body ?? {}) as { localPort?: number };
        const port = Number(body.localPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          return { status: 400, body: { ok: false, error: '无效端口号' } };
        }
        await provider.closePortForward(port);
        return { body: { ok: true } };
      },
    });
  },
});
