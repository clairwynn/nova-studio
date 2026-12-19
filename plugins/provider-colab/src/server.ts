import {
  defineServerPlugin,
  type AcquireGpuRequest,
  type ComputeProvider,
  type PluginContext,
} from '@nova/plugin-sdk';
import { WslColabDriver } from './driver.js';
import type { ColabDefaults } from './ledger.js';
import type { CliInstallMethod } from './wslHost.js';

export default defineServerPlugin({
  activate(ctx: PluginContext) {
    const getDistro = (): string => ctx.settings.get<string>('wslDistro', 'Ubuntu-24.04').trim() || 'Ubuntu-24.04';
    const getColabPath = (): string => ctx.settings.get<string>('colabPath', '').trim();
    const getPythonPath = (): string => ctx.settings.get<string>('colabPython', '').trim();
    const getProxyUrl = (): string => ctx.settings.get<string>('proxyUrl', '').trim();

    const driver = new WslColabDriver({
      providerId: ctx.pluginId,
      pluginRootDir: ctx.rootDir,
      dataDir: ctx.dataDir,
      getDistro,
      getColabPath,
      getPythonPath,
      getProxyUrl,
      onChanged: () => ctx.events.emit({ type: 'compute.changed', providerId: ctx.pluginId }),
      onNotify: (level, title, body) => ctx.events.emit({ type: 'notification', level, title, body }),
    });

    ctx.subscriptions.push({ dispose: () => driver.dispose() });

    const provider: ComputeProvider = {
      id: ctx.pluginId,
      displayName: 'Google Colab（星枢原生引擎）',
      getOverview: (o) => driver.getOverview(Boolean(o?.bypassCache)),
      switchAccount: async (accountId) => {
        try {
          const acc = await driver.switchAccount(accountId);
          return { ok: true, message: `已切换至账号 ${acc.email}` };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : String(err) };
        }
      },
      checkHealth: () => driver.checkHealth(),
      acquire: (req, onEvent, signal) => driver.acquire(req, onEvent, signal),
      release: (session) => driver.stopSession(session, 'user'),
      extend: async (session) => {
        const res = await driver.extendSession(session.endpoint || session.name, session.accountId);
        return { ok: res.ok, message: res.message };
      },
      exec: (session, script, opts) => driver.exec(session, script, opts, 'bash'),
      uploadFile: (s, l, r, t) => driver.uploadFile(s, l, r, t),
      downloadFile: (s, r, l, t) => driver.downloadFile(s, r, l, t),
      packAndUploadDir: (s, l, r, t) => driver.packAndUploadDir(s, l, r, t),
      downloadAndExtractDir: (s, r, l, t) => driver.downloadAndExtractDir(s, r, l, t),
      mountStorage: (s, req, hooks) => driver.mountStorage(s, req, hooks),
      openPortForward: (s, rp, lp) => driver.openPortForward(s, rp, lp),
      closePortForward: (lp) => driver.closePortForward(lp),
    };

    ctx.registry.registerComputeProvider(provider);

    // --- Core Overview & Full Workspace State ---
    ctx.registerRoute({
      method: 'GET',
      path: '/overview',
      handler: async (req) => ({ body: await driver.getOverview(req.query.fresh === '1') }),
    });
    ctx.registerRoute({
      method: 'GET',
      path: '/state',
      handler: async (req) => {
        const fresh = req.query.fresh === '1';
        const [environment, overview] = await Promise.all([
          driver.getEnvironment(fresh),
          driver.getOverview(fresh),
        ]);
        const slotStatus = environment.cliOk ? driver.getCachedSlotStatus() ?? (await driver.getSlotStatus()) : null;
        return {
          body: {
            environment,
            overview,
            slotStatus,
            pendingOAuth: driver.getPendingOAuth(),
            cliInstall: driver.getCliInstallState(),
            activeProvisions: driver.listActiveProvisions(),
            recentlyEnded: driver.listRecentlyEnded(),
            defaults: driver.getDefaults(),
          },
        };
      },
    });
    ctx.registerRoute({
      method: 'GET',
      path: '/health',
      handler: async () => ({ body: await driver.checkHealth() }),
    });

    // --- Environment & CLI Installer ---
    ctx.registerRoute({
      method: 'GET',
      path: '/environment',
      handler: async (req) => ({ body: await driver.getEnvironment(req.query.fresh === '1') }),
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/install-cli',
      handler: async (req) => {
        const body = (req.body ?? {}) as { method?: CliInstallMethod };
        const method = body.method === 'uv' || body.method === 'uv_install' || body.method === 'pip_user'
          ? body.method
          : 'uv';
        return { body: { ok: true, state: await driver.startCliInstall(method) } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/install-cli/cancel',
      handler: () => {
        driver.cancelCliInstall();
        return { body: { ok: true } };
      },
    });

    // --- Accounts & OAuth ---
    ctx.registerRoute({
      method: 'POST',
      path: '/accounts/adopt',
      handler: async () => ({ body: { ok: true, account: await driver.adoptCliAccount() } }),
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/accounts/oauth/start',
      handler: async () => ({ body: { ok: true, state: await driver.startOAuthLogin() } }),
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/accounts/oauth/submit',
      handler: async (req) => {
        const body = (req.body ?? {}) as { code?: string };
        if (!body.code?.trim()) return { status: 400, body: { ok: false, error: '请填写 Google 授权码' } };
        return { body: { ok: true, account: await driver.submitOAuthCode(body.code) } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/accounts/oauth/cancel',
      handler: async () => {
        await driver.cancelOAuthLogin();
        return { body: { ok: true } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/accounts/switch-preview',
      handler: (req) => {
        const body = (req.body ?? {}) as { accountId?: string };
        if (!body.accountId) return { status: 400, body: { ok: false, error: '缺少 accountId' } };
        return { body: { ok: true, impact: driver.previewSwitchImpact(body.accountId) } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/switch-account',
      handler: async (req) => {
        const body = (req.body ?? {}) as { accountId?: string };
        if (!body.accountId) return { status: 400, body: { ok: false, error: '缺少 accountId' } };
        const account = await driver.switchAccount(body.accountId);
        return { body: { ok: true, account, message: `已切换至 ${account.email}` } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/accounts/remove',
      handler: async (req) => {
        const body = (req.body ?? {}) as { accountId?: string };
        if (!body.accountId) return { status: 400, body: { ok: false, error: '缺少 accountId' } };
        await driver.removeAccount(body.accountId);
        return { body: { ok: true } };
      },
    });

    // --- Sessions, Provisioning & Auto-Stop Guard ---
    ctx.registerRoute({
      method: 'POST',
      path: '/sessions/start',
      handler: async (req) => {
        const body = (req.body ?? {}) as AcquireGpuRequest;
        if (!body.hardware) return { status: 400, body: { ok: false, error: '请选择目标显卡档位' } };
        // Start asynchronously so UI receives live provisioning stages via SSE
        void driver
          .acquire(body, () => {})
          .then((sess) => {
            ctx.events.emit({
              type: 'notification',
              level: 'success',
              title: `云卡已就绪：${sess.name}`,
              body: `${sess.gpuName || sess.hardware}${sess.vramMib ? ` · ${(sess.vramMib / 1024).toFixed(1)} GB` : ''}`,
            });
          })
          .catch((err) => {
            ctx.events.emit({
              type: 'notification',
              level: 'error',
              title: '开卡未成功',
              body: err instanceof Error ? err.message : String(err),
            });
          });
        return { body: { ok: true, started: true } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/sessions/cancel-provision',
      handler: (req) => {
        const body = (req.body ?? {}) as { taskId?: string };
        if (!body.taskId) return { status: 400, body: { ok: false, error: '缺少 taskId' } };
        return { body: { ok: driver.cancelProvision(body.taskId) } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/stop',
      handler: async (req) => {
        const body = (req.body ?? {}) as { sessionName?: string; endpoint?: string; accountId?: string };
        if (!body.sessionName && !body.endpoint) {
          return { status: 400, body: { ok: false, error: '缺少 sessionName 或 endpoint' } };
        }
        await driver.stopSession(
          { name: body.sessionName || body.endpoint || '', endpoint: body.endpoint, accountId: body.accountId },
          'user',
        );
        return { body: { ok: true } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/extend',
      handler: async (req) => {
        const body = (req.body ?? {}) as { sessionName?: string; endpoint?: string; accountId?: string; bySec?: number };
        const key = body.endpoint || body.sessionName;
        if (!key) return { status: 400, body: { ok: false, error: '缺少 sessionName' } };
        return { body: await driver.extendSession(key, body.accountId, body.bySec) };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/sessions/set-auto-stop',
      handler: async (req) => {
        const body = (req.body ?? {}) as { sessionName?: string; endpoint?: string; accountId?: string; inSec?: number };
        const key = body.endpoint || body.sessionName;
        if (!key || !body.inSec) return { status: 400, body: { ok: false, error: '缺少会话或时长参数' } };
        return { body: await driver.setAutoStop(key, body.accountId, Number(body.inSec)) };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/sessions/cancel-auto-stop',
      handler: async (req) => {
        const body = (req.body ?? {}) as { sessionName?: string; endpoint?: string; accountId?: string };
        const key = body.endpoint || body.sessionName;
        if (!key) return { status: 400, body: { ok: false, error: '缺少会话标识' } };
        return { body: await driver.cancelAutoStop(key, body.accountId) };
      },
    });

    // --- OpenSSH Port Forwarding ---
    ctx.registerRoute({
      method: 'POST',
      path: '/forward',
      handler: async (req) => {
        const body = (req.body ?? {}) as {
          sessionName?: string;
          accountId?: string;
          remotePort?: number;
          localPort?: number;
          healthPath?: string;
        };
        if (!body.sessionName) return { status: 400, body: { ok: false, error: '缺少 sessionName' } };
        const fwd = await driver.openPortForward(
          {
            id: body.sessionName,
            name: body.sessionName,
            providerId: ctx.pluginId,
            accountId: body.accountId,
            hardware: 'GPU',
            status: 'running',
          },
          Number(body.remotePort),
          Number(body.localPort ?? body.remotePort),
          body.healthPath,
        );
        return { body: { ok: true, forward: fwd } };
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
        await driver.closePortForward(port);
        return { body: { ok: true } };
      },
    });

    // --- Quick Command Execution ---
    ctx.registerRoute({
      method: 'POST',
      path: '/exec',
      handler: async (req) => {
        const body = (req.body ?? {}) as {
          sessionName?: string;
          accountId?: string;
          language?: 'bash' | 'python';
          code?: string;
          timeoutSec?: number;
        };
        if (!body.sessionName || !body.code?.trim()) {
          return { status: 400, body: { ok: false, error: '缺少会话名或执行命令' } };
        }
        const res = await driver.exec(
          {
            id: body.sessionName,
            name: body.sessionName,
            providerId: ctx.pluginId,
            accountId: body.accountId,
            hardware: 'GPU',
            status: 'running',
          },
          body.code,
          { timeoutMs: Math.min(600, Math.max(15, Number(body.timeoutSec || 120))) * 1000 },
          body.language === 'python' ? 'python' : 'bash',
        );
        return { body: res };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/exec/cancel',
      handler: async (req) => {
        const body = (req.body ?? {}) as { runId?: string };
        if (!body.runId) return { status: 400, body: { ok: false, error: '缺少 runId' } };
        return { body: { ok: await driver.cancelExec(body.runId) } };
      },
    });

    // --- 15 Guard & Provisioning Defaults ---
    ctx.registerRoute({ method: 'GET', path: '/defaults', handler: () => ({ body: { defaults: driver.getDefaults() } }) });
    ctx.registerRoute({
      method: 'PUT',
      path: '/defaults',
      handler: (req) => ({ body: { ok: true, defaults: driver.updateDefaults((req.body ?? {}) as Partial<ColabDefaults>) } }),
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/defaults/reset',
      handler: () => ({ body: { ok: true, defaults: driver.resetDefaults() } }),
    });
  },
});
