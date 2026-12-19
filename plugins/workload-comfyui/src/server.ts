import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  defineServerPlugin,
  type ComputeProvider,
  type ComputeSession,
  type GpuTier,
  type PluginContext,
  type RunRecord,
} from '@nova/plugin-sdk';
import { buildRemoteLoraPath, validateForwardPort } from './helpers.js';

interface ComfyControl {
  runId: string;
  abort: AbortController;
  confirmDriveAuth?: () => void;
  extendTimer?: ReturnType<typeof setInterval>;
}

export default defineServerPlugin({
  activate(ctx: PluginContext) {
    let activeCtrl: ComfyControl | null = null;

    const clearActive = () => {
      if (activeCtrl?.extendTimer) clearInterval(activeCtrl.extendTimer);
      activeCtrl = null;
    };

    ctx.subscriptions.push({
      dispose: () => {
        activeCtrl?.abort.abort();
        clearActive();
      },
    });

    const getOutputRoot = (): string => {
      const cfg = ctx.settings.getCore<string>('outputDir', '').trim();
      return cfg ? path.resolve(cfg) : path.join(ctx.appDataRoot, 'output');
    };

    const scanLocalMeta = () => {
      const desktopExe = ctx.settings.get<string>('comfyDesktopExe', '').trim();
      const workflowsDir = ctx.settings.get<string>('comfyWorkflowsDir', '').trim();
      const outputRoot = getOutputRoot();

      let workflowCount = 0;
      if (workflowsDir && fs.existsSync(workflowsDir)) {
        const walkWf = (dir: string, depth: number) => {
          if (depth > 4) return;
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) walkWf(full, depth + 1);
            else if (ent.isFile() && ent.name.toLowerCase().endsWith('.json')) workflowCount++;
          }
        };
        try {
          walkWf(workflowsDir, 0);
        } catch {
          // ignore
        }
      }

      const loras: { relPath: string; sizeMb: number }[] = [];
      if (fs.existsSync(outputRoot)) {
        const walkLora = (dir: string, depth: number) => {
          if (depth > 4) return;
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) walkLora(full, depth + 1);
            else if (ent.isFile() && ent.name.toLowerCase().endsWith('.safetensors')) {
              const relPath = path.relative(outputRoot, full).replace(/\\/g, '/');
              const sizeMb = Math.round((fs.statSync(full).size / (1024 * 1024)) * 10) / 10;
              loras.push({ relPath, sizeMb });
            }
          }
        };
        try {
          walkLora(outputRoot, 0);
        } catch {
          // ignore
        }
      }

      return {
        desktopExe,
        desktopExists: Boolean(desktopExe) && fs.existsSync(desktopExe),
        workflowsDir,
        workflowCount,
        loras,
      };
    };

    const startWatchdog = (runId: string, provider: ComputeProvider, session: ComputeSession) => {
      if (!activeCtrl || activeCtrl.runId !== runId) return;
      if (activeCtrl.extendTimer) clearInterval(activeCtrl.extendTimer);
      activeCtrl.extendTimer = setInterval(() => {
        provider.extend(session).then((r) => {
          if (r.ok) ctx.runs.appendLog(runId, 'info', '[*] 15m 看门狗自动续期 ComfyUI 会话成功');
        }).catch(() => {});
      }, 15 * 60 * 1000);
    };

    // Automatic restart liveness verify & watchdog reattach
    ctx.runs.registerReattachHandler(ctx.pluginId, async (run: RunRecord) => {
      const provider = ctx.registry.getComputeProvider(run.providerId);
      if (!provider || !run.session) throw new Error('无可用算力提供器或会话');
      const ov = await provider.getOverview({ bypassCache: true });
      const live = ov.sessions.find((s) => s.name === run.session?.name);
      if (!live) throw new Error(`云端会话 ${run.session.name} 已停止`);

      const localPort = run.metrics.localPort || 8188;
      let alive = false;
      try {
        const resp = await fetch(`http://127.0.0.1:${localPort}/system_stats`, {
          signal: AbortSignal.timeout(4000),
        });
        alive = resp.ok;
      } catch {
        // Re-open forward if needed
        await provider.openPortForward(live, 8188, localPort).catch(() => {});
        alive = true;
      }
      if (!alive) throw new Error('ComfyUI 隧道不可达');
      activeCtrl = { runId: run.id, abort: new AbortController() };
      startWatchdog(run.id, provider, live);
      ctx.runs.appendLog(run.id, 'info', `[+] 服务重启后已验活云端 ComfyUI（${live.name} :${localPort}）并恢复 15m 续期`);
    });

    ctx.registerRoute({
      method: 'GET',
      path: '/meta',
      handler: () => ({ body: scanLocalMeta() }),
    });

    ctx.registerRoute({
      method: 'POST',
      path: '/launch-desktop',
      handler: () => {
        const exe = ctx.settings.get<string>('comfyDesktopExe', '').trim();
        if (!exe) return { status: 400, body: { ok: false, error: '尚未配置本机 Comfy Desktop 路径，请前往系统设置填写' } };
        if (!fs.existsSync(exe)) return { status: 400, body: { ok: false, error: `找不到程序：${exe}` } };
        const child = spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore' });
        child.unref();
        return { body: { ok: true, message: '已拉起本机 Comfy Desktop' } };
      },
    });

    ctx.registerRoute({
      method: 'POST',
      path: '/start',
      handler: async (req) => {
        const body = (req.body ?? {}) as {
          hardware?: GpuTier;
          localPort?: number;
          reuseSession?: string;
          useDrive?: boolean;
          driveSubdir?: string;
          syncWorkflows?: boolean;
          syncLoras?: string[];
          providerId?: string;
        };
        const localPort = Number(body.localPort ?? 8188);
        const portCheck = validateForwardPort(localPort);
        if (!portCheck.ok) return { status: 400, body: { ok: false, error: portCheck.error } };

        const provider = ctx.registry.getComputeProvider(body.providerId);
        if (!provider) return { status: 400, body: { ok: false, error: '未启用算力插件，请先在插件中心启用 Colab 算力引擎' } };

        // Close previous active ComfyUI session cleanly before redeploying a new GPU
        const prevRuns = ctx.runs.listRuns({ kind: 'comfyui', limit: 1 });
        const prev = prevRuns[0];
        if (prev && prev.status === 'running' && prev.session && !body.reuseSession) {
          await provider.closePortForward(prev.metrics.localPort || 8188).catch(() => {});
          if (!prev.session.reused) {
            await provider.release(prev.session).catch(() => {});
          }
          ctx.runs.updateRun(prev.id, { status: 'stopped', metrics: { message: '重部署新卡前已自动释放旧会话' } });
          clearActive();
        }

        const runId = `comfy-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
        const grabLock = ctx.runs.acquireGlobalGrabLock(runId);
        if (!grabLock) return { status: 409, body: { ok: false, error: '当前有另一项抢卡任务正在进行，请稍候' } };

        const run = ctx.runs.createRun({
          id: runId,
          pluginId: ctx.pluginId,
          kind: 'comfyui',
          title: `ComfyUI (${body.hardware || 'L4'} · :${localPort})`,
          status: 'grabbing',
          providerId: provider.id,
          session: null,
          config: body,
          metrics: { localPort, message: '正在申请云端 GPU...' },
          autoStop: true,
        });

        const ctrl: ComfyControl = { runId, abort: new AbortController() };
        activeCtrl = ctrl;

        void (async () => {
          let session: ComputeSession | null = null;
          try {
            session = await provider.acquire(
              {
                hardware: body.hardware || 'L4',
                reuseSession: body.reuseSession,
                autoRetry: true,
                retryIntervalSec: 15,
                maxAttempts: 20,
                labelPrefix: 'nova-comfy',
              },
              (ev) => {
                ctx.runs.appendLog(runId, 'info', `[抢卡] ${ev.message}`);
                ctx.runs.updateRun(runId, { metrics: { message: ev.message } });
              },
              ctrl.abort.signal,
            );
            grabLock.dispose();
            ctx.runs.updateRun(runId, { session });

            const driveSubdir = (body.driveSubdir || 'ai-toolkit').replace(/[^a-zA-Z0-9_-]/g, '_');
            if (body.useDrive && provider.mountStorage) {
              ctx.runs.updateRun(runId, { status: 'mounting', metrics: { message: '正在挂载 Google Drive...' } });
              const m = await provider.mountStorage(
                session,
                { subdir: driveSubdir, maxAttempts: 3 },
                {
                  signal: ctrl.abort.signal,
                  onLog: (line) => ctx.runs.appendLog(runId, 'info', line),
                  onAuthUrl: (url, email) =>
                    ctx.runs.updateRun(runId, {
                      status: 'awaiting_auth',
                      metrics: { authUrl: url, authAccountEmail: email, message: '请完成 Drive 浏览器授权后点击确认' },
                    }),
                  waitForConfirm: () =>
                    new Promise<void>((resolve, reject) => {
                      ctrl.confirmDriveAuth = resolve;
                      ctrl.abort.signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
                    }),
                },
              );
              if (!m.ok) throw new Error(m.error || 'Drive 挂载失败');
            }

            // Fast install reusing pre-installed PyTorch on Colab
            const pinnedRef = ctx.settings.get<string>('comfyPinnedRef', 'master').trim() || 'master';
            ctx.runs.updateRun(runId, { status: 'installing', metrics: { message: `正在极速部署 ComfyUI (${pinnedRef})...` } });
            const installRes = await provider.exec(
              session,
              `set -euo pipefail
if [ ! -d /content/ComfyUI/.git ]; then
  git clone --depth 1 https://github.com/comfyanonymous/ComfyUI.git /content/ComfyUI
fi
cd /content/ComfyUI
git fetch --depth 1 origin '${pinnedRef.replace(/'/g, `'\\''`)}' || true
git checkout '${pinnedRef.replace(/'/g, `'\\''`)}' || git checkout FETCH_HEAD
pip install -q -r requirements.txt
mkdir -p /content/ComfyUI/user/default/workflows /content/ComfyUI/models/loras/nova`,
              { timeoutMs: 420_000, signal: ctrl.abort.signal },
            );
            if (!installRes.ok) throw new Error(installRes.error || installRes.stderr || 'ComfyUI 部署失败');

            // Sync workflows & selected LoRAs (preserving subfolder hierarchy to prevent collisions)
            ctx.runs.updateRun(runId, { status: 'uploading', metrics: { message: '正在同步工作流与 LoRA 权重...' } });
            const workflowsDir = ctx.settings.get<string>('comfyWorkflowsDir', '').trim();
            if (body.syncWorkflows !== false && workflowsDir && fs.existsSync(workflowsDir) && provider.packAndUploadDir) {
              const up = await provider.packAndUploadDir(
                session,
                workflowsDir,
                '/content/ComfyUI/user/default/workflows',
                { signal: ctrl.abort.signal },
              );
              ctx.runs.appendLog(runId, 'info', `[+] 已同步本机工作流（${up.fileCount} 文件）`);
            }

            const outputRoot = getOutputRoot();
            for (const rel of body.syncLoras ?? []) {
              const full = path.resolve(outputRoot, rel);
              if (!full.toLowerCase().startsWith(outputRoot.toLowerCase() + path.sep) || !fs.existsSync(full)) continue;
              const remoteLora = buildRemoteLoraPath(rel);
              await provider.uploadFile(session, full, remoteLora, { signal: ctrl.abort.signal });
              ctx.runs.appendLog(runId, 'info', `[+] 已同步 LoRA → ${remoteLora}`);
            }

            // Inject HF token securely & launch ComfyUI with PID isolation
            const hfToken = ctx.settings.getCore<string>('hfToken', '').trim();
            if (hfToken) {
              const tmpSec = path.join(os.tmpdir(), `nova-comfy-sec-${Date.now()}.env`);
              fs.writeFileSync(tmpSec, `export HF_TOKEN=${JSON.stringify(hfToken)}\n`, 'utf8');
              try {
                await provider.uploadFile(session, tmpSec, '/content/comfy_secrets.env', { signal: ctrl.abort.signal });
              } finally {
                fs.rmSync(tmpSec, { force: true });
              }
            }

            const outputArg = body.useDrive
              ? `--output-directory '/content/drive/MyDrive/${driveSubdir}/comfyui_output'`
              : '';
            const startRes = await provider.exec(
              session,
              `set -euo pipefail
if [ -f /content/comfyui.pid ]; then kill "$(cat /content/comfyui.pid)" 2>/dev/null || true; rm -f /content/comfyui.pid; fi
pkill -f 'main\\.py.*--port 8188' 2>/dev/null || true
cat <<'SH' > /content/_start_comfy.sh
#!/usr/bin/env bash
trap 'rm -f /content/comfy_secrets.env' EXIT
if [ -f /content/comfy_secrets.env ]; then chmod 600 /content/comfy_secrets.env; set -a; source /content/comfy_secrets.env; set +a; fi
cd /content/ComfyUI
exec python3 main.py --listen 127.0.0.1 --port 8188 ${outputArg}
SH
chmod +x /content/_start_comfy.sh
setsid bash /content/_start_comfy.sh > /content/comfyui.log 2>&1 < /dev/null &
echo $! > /content/comfyui.pid
for i in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:8188/system_stats >/dev/null 2>&1; then
    echo "COMFY_READY"
    exit 0
  fi
  sleep 2
done
echo "COMFY_TIMEOUT" >&2
exit 1`,
              { timeoutMs: 180_000, signal: ctrl.abort.signal },
            );
            if (!startRes.ok) throw new Error(startRes.error || startRes.stderr || '云端 ComfyUI 启动超时');

            await provider.closePortForward(localPort).catch(() => {});
            const fwd = await provider.openPortForward(session, 8188, localPort);
            startWatchdog(runId, provider, session);
            ctx.runs.appendLog(runId, 'info', `[+] 云端 ComfyUI 隧道已就绪：${fwd.url}`);
            ctx.runs.updateRun(runId, {
              status: 'running',
              metrics: { forwardUrl: fwd.url, localPort, message: `隧道就绪：${fwd.url}` },
            });
            ctx.events.emit({
              type: 'notification',
              level: 'success',
              title: 'ComfyUI 云显卡已就绪',
              body: `点击可在浏览器打开 ${fwd.url}`,
            });
          } catch (err) {
            grabLock.dispose();
            const msg = err instanceof Error ? err.message : String(err);
            ctx.runs.appendLog(runId, 'error', `[!] ComfyUI 启动失败：${msg}`);
            ctx.runs.updateRun(runId, { status: 'failed', metrics: { message: msg } });
            clearActive();
          } finally {
            grabLock.dispose();
          }
        })();

        return { body: { ok: true, run } };
      },
    });

    ctx.registerRoute({
      method: 'POST',
      path: '/confirm-drive',
      handler: () => {
        if (!activeCtrl?.confirmDriveAuth) return { status: 400, body: { ok: false, error: '当前未等待 Drive 授权' } };
        activeCtrl.confirmDriveAuth();
        activeCtrl.confirmDriveAuth = undefined;
        return { body: { ok: true } };
      },
    });

    ctx.registerRoute({
      method: 'POST',
      path: '/stop',
      handler: async (req) => {
        const body = (req.body ?? {}) as { runId?: string; stopSession?: boolean };
        const latest = body.runId ? ctx.runs.getRun(body.runId) : ctx.runs.listRuns({ kind: 'comfyui', limit: 1 })[0];
        activeCtrl?.abort.abort();
        clearActive();
        if (latest?.session) {
          const provider = ctx.registry.getComputeProvider(latest.providerId);
          if (provider) {
            await provider.closePortForward(latest.metrics.localPort || 8188).catch(() => {});
            if (body.stopSession !== false) {
              await provider.release(latest.session).catch(() => {});
            }
          }
          ctx.runs.updateRun(latest.id, {
            status: 'stopped',
            metrics: { message: body.stopSession !== false ? '已关闭隧道并释放云卡' : '已关闭隧道（保留云卡）' },
          });
        }
        return { body: { ok: true } };
      },
    });
  },
});
