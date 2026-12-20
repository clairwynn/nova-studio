import {
  defineServerPlugin,
  type AcquireGpuRequest,
  type ComputeProvider,
  type PluginContext,
} from '@nova/plugin-sdk';
import { WslColabDriver } from './driver.js';
import type { ColabDefaults } from './ledger.js';
import {
  assertAccountId,
  assertOptionalHealthPath,
  isValidAccountId,
  isValidSessionName,
  parseFiniteNumber,
  parseValidGpuTier,
} from './validators.js';
import type { CliInstallMethod } from './wslHost.js';

function optionalAccountId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  return assertAccountId(raw);
}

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
    ctx.subscriptions.push(
      ctx.events.on('settings.changed', (ev) => {
        if (ev.scope === ctx.pluginId) {
          driver.onSettingsChanged();
        }
      }),
    );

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
        // Automated workload keepalive uses sliding window so deadlines never compound indefinitely
        const res = await driver.extendSession(session.endpoint || session.name, session.accountId, undefined, 'sliding');
        return { ok: res.ok, message: res.message };
      },
      exec: (session, script, opts) => driver.exec(session, script, opts, 'bash'),
      uploadFile: (s, l, r, t) => driver.uploadFile(s, l, r, t),
      downloadFile: (s, r, l, t) => driver.downloadFile(s, r, l, t),
      packAndUploadDir: (s, l, r, t) => driver.packAndUploadDir(s, l, r, t),
      downloadAndExtractDir: (s, r, l, t) => driver.downloadAndExtractDir(s, r, l, t),
      mountStorage: (s, req, hooks) => driver.mountStorage(s, req, hooks),
      openPortForward: (s, rp, lp, hp) => driver.openPortForward(s, rp, lp, hp),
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
        // Warm environment & proxy bridge first so overview + slotStatus share the same bridged network
        const environment = await driver.getEnvironment(fresh);
        const overview = await driver.getOverview(fresh);
        const slotStatus = environment.cliOk ? driver.getCachedSlotStatus() ?? (await driver.getSlotStatus(fresh)) : null;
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
        const method =
          body.method === 'uv' || body.method === 'uv_install' || body.method === 'pip_user' ? body.method : 'uv';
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
    ctx.registerRoute({
      method: 'POST',
      path: '/apply-patches',
      handler: async () => ({ body: await driver.reapplyPatches() }),
    });

    // --- Accounts & OAuth ---
    ctx.registerRoute({
      method: 'POST',
      path: '/accounts/adopt',
      handler: async () => ({ body: { ok: true, account: await driver.adoptCliAccount() } }),
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/accounts/clear-legacy',
      handler: async () => {
        await driver.clearLegacyToken();
        return { body: { ok: true } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/accounts/oauth/start',
      handler: async (req) => {
        const body = (req.body ?? {}) as { forceReplaceUnadopted?: boolean };
        return {
          body: {
            ok: true,
            state: await driver.startOAuthLogin({ forceReplaceUnadopted: Boolean(body.forceReplaceUnadopted) }),
          },
        };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/accounts/oauth/submit',
      handler: async (req) => {
        const body = (req.body ?? {}) as { code?: unknown };
        if (typeof body.code !== 'string' || !body.code.trim()) {
          return { status: 400, body: { ok: false, error: '请填写 Google 授权码' } };
        }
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
        const body = (req.body ?? {}) as { accountId?: unknown };
        if (typeof body.accountId !== 'string' || !body.accountId.trim()) {
          return { status: 400, body: { ok: false, error: '缺少 accountId' } };
        }
        return { body: { ok: true, impact: driver.previewSwitchImpact(body.accountId.trim()) } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/switch-account',
      handler: async (req) => {
        const body = (req.body ?? {}) as { accountId?: unknown };
        if (typeof body.accountId !== 'string' || !body.accountId.trim()) {
          return { status: 400, body: { ok: false, error: '缺少 accountId' } };
        }
        const account = await driver.switchAccount(body.accountId.trim());
        return { body: { ok: true, account, message: `已切换至 ${account.email}` } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/accounts/remove',
      handler: async (req) => {
        const body = (req.body ?? {}) as { accountId?: unknown };
        if (!isValidAccountId(body.accountId)) {
          return { status: 400, body: { ok: false, error: '无效的 accountId' } };
        }
        await driver.removeAccount(body.accountId);
        return { body: { ok: true } };
      },
    });

    // --- Sessions, Provisioning & Auto-Stop Guard ---
    ctx.registerRoute({
      method: 'POST',
      path: '/sessions/start',
      handler: async (req) => {
        const raw = (req.body ?? {}) as Record<string, unknown>;
        const hardware = parseValidGpuTier(raw.hardware);
        if (!hardware) {
          return { status: 400, body: { ok: false, error: '无效的目标显卡档位' } };
        }
        let startReq: AcquireGpuRequest;
        try {
          const optNum = (key: string, min: number, max: number, integer: boolean, label: string): number | null | undefined => {
            const v = raw[key];
            if (v === undefined) return undefined;
            if (v === null) return null;
            return parseFiniteNumber(v, { min, max, integer, label });
          };
          const optInt = (key: string, min: number, max: number, label: string): number | undefined => {
            const v = raw[key];
            if (v === undefined || v === null) return undefined;
            return parseFiniteNumber(v, { min, max, integer: true, label });
          };
          const sessionName = typeof raw.sessionName === 'string' && raw.sessionName.trim() ? raw.sessionName.trim() : undefined;
          const reuseSession = typeof raw.reuseSession === 'string' && raw.reuseSession.trim() ? raw.reuseSession.trim() : undefined;
          const labelPrefix = typeof raw.labelPrefix === 'string' && raw.labelPrefix.trim() ? raw.labelPrefix.trim().slice(0, 24) : undefined;
          const onExhausted =
            raw.onExhausted === 'keep_last' ? 'keep_last' : raw.onExhausted === 'stop_and_fail' ? 'stop_and_fail' : undefined;
          startReq = {
            hardware,
            sessionName,
            reuseSession,
            labelPrefix,
            highMem: typeof raw.highMem === 'boolean' ? raw.highMem : undefined,
            autoRetry: typeof raw.autoRetry === 'boolean' ? raw.autoRetry : undefined,
            minVramMib: optInt('minVramMib', 0, 200_000, '最小显存门槛(MiB)'),
            maxRuntimeSec: optNum('maxRuntimeSec', 300, 86_400, true, '最大运行时长(秒)'),
            idleTimeoutSec: optNum('idleTimeoutSec', 300, 43_200, true, '空闲自停时长(秒)'),
            maxSpendCu: optNum('maxSpendCu', 0.1, 10_000, false, '单次 CU 上限'),
            minBalanceCu: optNum('minBalanceCu', 0, 10_000, false, '账号保底余额'),
            maxAttempts: optInt('maxAttempts', 1, 20, '最大重试次数'),
            retryIntervalSec: optInt('retryIntervalSec', 5, 300, '排队重试间隔(秒)'),
            maxWaitSec: optInt('maxWaitSec', 60, 7200, '最长等待时长(秒)'),
            onExhausted,
          };
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }
        const pre = await driver.validateStartRequest(startReq);
        if (!pre.ok) {
          return { status: pre.status, body: { ok: false, error: pre.error } };
        }
        // Start asynchronously after synchronous validation so UI receives live provisioning stages via SSE
        void driver
          .acquire(startReq, () => {})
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
        const body = (req.body ?? {}) as { taskId?: unknown };
        if (typeof body.taskId !== 'string' || !body.taskId.trim()) {
          return { status: 400, body: { ok: false, error: '缺少 taskId' } };
        }
        return { body: { ok: driver.cancelProvision(body.taskId.trim()) } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/stop',
      handler: async (req) => {
        const body = (req.body ?? {}) as { sessionName?: unknown; endpoint?: unknown; accountId?: unknown };
        const sessionName = typeof body.sessionName === 'string' ? body.sessionName.trim() : '';
        const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
        if (!sessionName && !endpoint) {
          return { status: 400, body: { ok: false, error: '缺少 sessionName 或 endpoint' } };
        }
        let accountId: string | undefined;
        try {
          accountId = optionalAccountId(body.accountId);
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }
        await driver.stopSession({ name: sessionName || endpoint, endpoint: endpoint || undefined, accountId }, 'user');
        return { body: { ok: true } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/extend',
      handler: async (req) => {
        const body = (req.body ?? {}) as { sessionName?: unknown; endpoint?: unknown; accountId?: unknown; bySec?: unknown };
        const key =
          (typeof body.endpoint === 'string' && body.endpoint.trim()) ||
          (typeof body.sessionName === 'string' && body.sessionName.trim()) ||
          '';
        if (!key) return { status: 400, body: { ok: false, error: '缺少 sessionName' } };
        try {
          const accountId = optionalAccountId(body.accountId);
          const bySec =
            body.bySec === undefined || body.bySec === null
              ? undefined
              : parseFiniteNumber(body.bySec, { min: 300, max: 86_400, integer: true, label: '续期时长(秒)' });
          return { body: await driver.extendSession(key, accountId, bySec, 'additive') };
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/sessions/set-auto-stop',
      handler: async (req) => {
        const body = (req.body ?? {}) as { sessionName?: unknown; endpoint?: unknown; accountId?: unknown; inSec?: unknown };
        const key =
          (typeof body.endpoint === 'string' && body.endpoint.trim()) ||
          (typeof body.sessionName === 'string' && body.sessionName.trim()) ||
          '';
        if (!key) return { status: 400, body: { ok: false, error: '缺少会话标识' } };
        try {
          const accountId = optionalAccountId(body.accountId);
          const inSec = parseFiniteNumber(body.inSec, { min: 300, max: 86_400, integer: true, label: '自动停卡时长(秒)' });
          return { body: await driver.setAutoStop(key, accountId, inSec) };
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/sessions/cancel-auto-stop',
      handler: async (req) => {
        const body = (req.body ?? {}) as { sessionName?: unknown; endpoint?: unknown; accountId?: unknown };
        const key =
          (typeof body.endpoint === 'string' && body.endpoint.trim()) ||
          (typeof body.sessionName === 'string' && body.sessionName.trim()) ||
          '';
        if (!key) return { status: 400, body: { ok: false, error: '缺少会话标识' } };
        try {
          const accountId = optionalAccountId(body.accountId);
          return { body: await driver.cancelAutoStop(key, accountId) };
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }
      },
    });

    // --- OpenSSH Port Forwarding ---
    ctx.registerRoute({
      method: 'POST',
      path: '/forward',
      handler: async (req) => {
        const body = (req.body ?? {}) as {
          sessionName?: unknown;
          accountId?: unknown;
          remotePort?: unknown;
          localPort?: unknown;
          healthPath?: unknown;
        };
        if (typeof body.sessionName !== 'string' || !isValidSessionName(body.sessionName.trim())) {
          return { status: 400, body: { ok: false, error: '无效的 sessionName' } };
        }
        try {
          const accountId = optionalAccountId(body.accountId);
          const remotePort = parseFiniteNumber(body.remotePort, { min: 1, max: 65535, integer: true, label: '云端端口' });
          const localPort =
            body.localPort === undefined || body.localPort === null || body.localPort === ''
              ? remotePort
              : parseFiniteNumber(body.localPort, { min: 1, max: 65535, integer: true, label: '本机端口' });
          const healthPath = assertOptionalHealthPath(body.healthPath);
          const fwd = await driver.openPortForward(
            {
              id: body.sessionName.trim(),
              name: body.sessionName.trim(),
              providerId: ctx.pluginId,
              accountId,
              hardware: 'GPU',
              status: 'running',
            },
            remotePort,
            localPort,
            healthPath,
          );
          return { body: { ok: true, forward: fwd } };
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/close-forward',
      handler: async (req) => {
        const body = (req.body ?? {}) as { localPort?: unknown };
        let port: number;
        try {
          port = parseFiniteNumber(body.localPort, { min: 1, max: 65535, integer: true, label: '本地端口' });
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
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
          sessionName?: unknown;
          accountId?: unknown;
          language?: unknown;
          code?: unknown;
          timeoutSec?: unknown;
        };
        if (typeof body.sessionName !== 'string' || !isValidSessionName(body.sessionName.trim()) || typeof body.code !== 'string' || !body.code.trim()) {
          return { status: 400, body: { ok: false, error: '缺少或无效的会话名或执行命令' } };
        }
        let accountId: string | undefined;
        let timeoutSec = 120;
        try {
          accountId = optionalAccountId(body.accountId);
          if (body.timeoutSec !== undefined && body.timeoutSec !== null && body.timeoutSec !== '') {
            timeoutSec = parseFiniteNumber(body.timeoutSec, { min: 15, max: 600, integer: true, label: '超时秒数' });
          }
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }
        const res = await driver.exec(
          {
            id: body.sessionName.trim(),
            name: body.sessionName.trim(),
            providerId: ctx.pluginId,
            accountId,
            hardware: 'GPU',
            status: 'running',
          },
          body.code,
          { timeoutMs: timeoutSec * 1000, signal: req.signal },
          body.language === 'python' ? 'python' : 'bash',
        );
        return { body: res };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/exec/cancel',
      handler: async (req) => {
        const body = (req.body ?? {}) as { runId?: unknown };
        if (typeof body.runId !== 'string' || !body.runId.trim()) {
          return { status: 400, body: { ok: false, error: '缺少 runId' } };
        }
        return { body: { ok: await driver.cancelExec(body.runId.trim()) } };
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
