import { randomUUID } from 'node:crypto';
import { defineServerPlugin, type PluginContext } from '@stelaxis/plugin-sdk';
import { WslColabDriver, type ColabDriver } from './driver.js';
import { inspectLocalTools } from './localTools.js';
import type { ColabDefaults } from './ledger.js';
import { createColabComputeProvider } from './computeProvider.js';
import { claimManualSession } from './sessionOwnership.js';
import { optionalAccountId, parseStartSessionPayload } from './routeValidators.js';
import { registerCoreAndAccountRoutes } from './serverRoutes.js';
import { assertOptionalHealthPath, isValidSessionName, parseFiniteNumber } from './validators.js';
export * from './computeProvider.js';

export function registerColabRoutes(ctx: PluginContext, driver: ColabDriver): void {
  registerCoreAndAccountRoutes(ctx, driver);

  // --- Sessions, Provisioning & Auto-Stop Guard ---
  ctx.registerRoute({
    method: 'POST', path: '/sessions/start',
    handler: async (req) => {
      let startReq;
      try { startReq = parseStartSessionPayload(req.body); } catch (err) {
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }
      const lock = ctx.runs?.acquireGlobalGrabLock?.('manual-' + randomUUID());
      if (lock === null) return { status: 409, body: { ok: false, error: '有其他任务正在申请算力' } };
      let delegated = false;
      try {
        const pre = await driver.validateStartRequest(startReq);
        if (!pre.ok) return { status: pre.status, body: { ok: false, error: pre.error } };
        const claim = startReq.reuseSession
          ? await claimManualSession(ctx, driver, { name: startReq.reuseSession, accountId: startReq.expectedAccountId }, '复用会话')
          : { ok: true as const, lock: undefined, session: undefined };
        if (!claim.ok) return { status: claim.status, body: claim.body };
        const approved = claim.session
          ? { ...startReq, expectedAccountId: claim.session.accountId, reuseSession: claim.session.endpoint }
          : startReq;
        void Promise.resolve().then(() => driver.acquire(approved, () => {}))
          .then((session) => {
            ctx.events.emit({
              type: 'notification', level: 'success', title: '云卡已就绪：' + session.name,
              body: session.gpuName || session.hardware,
            });
          })
          .catch((error) => {
            ctx.events.emit({ type: 'notification', level: 'error', title: '开卡未成功', body: error instanceof Error ? error.message : String(error) });
          }).finally(async () => {
            try { await claim.lock?.dispose(); } finally { await lock?.dispose(); }
          });
        delegated = true;
        return { body: { ok: true, started: true } };
      } finally {
        if (!delegated) await lock?.dispose();
      }
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/sessions/cancel-provision',
    handler: (req) => {
      const body = (req.body ?? {}) as { taskId?: unknown };
      if (typeof body.taskId !== 'string' || !body.taskId.trim()) return { status: 400, body: { ok: false, error: '缺少 taskId' } };
      return { body: { ok: driver.cancelProvision(body.taskId.trim()) } };
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/stop',
    handler: async (req) => {
      const body = (req.body ?? {}) as { sessionName?: unknown; endpoint?: unknown; accountId?: unknown };
      const sessionName = typeof body.sessionName === 'string' ? body.sessionName.trim() : '';
      const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
      if (!sessionName && !endpoint) return { status: 400, body: { ok: false, error: '缺少 sessionName 或 endpoint' } };
      let accountId: string | undefined;
      try { accountId = optionalAccountId(body.accountId); } catch (err) {
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }
      const target = { name: sessionName || endpoint, endpoint: endpoint || undefined, accountId };
      const claim = await claimManualSession(ctx, driver, target, '手动停卡');
      if (!claim.ok) return { status: claim.status, body: claim.body };
      try {
        await driver.stopSession(claim.session ?? target, 'user');
      } finally {
        await claim.lock?.dispose();
      }
      return { body: { ok: true } };
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/extend',
    handler: async (req) => {
      const body = (req.body ?? {}) as { sessionName?: unknown; endpoint?: unknown; accountId?: unknown; bySec?: unknown };
      const key = (typeof body.endpoint === 'string' && body.endpoint.trim()) || (typeof body.sessionName === 'string' && body.sessionName.trim()) || '';
      if (!key) return { status: 400, body: { ok: false, error: '缺少 sessionName' } };
      try {
        const accountId = optionalAccountId(body.accountId);
        const bySec = body.bySec === undefined || body.bySec === null
          ? undefined : parseFiniteNumber(body.bySec, { min: 300, max: 86_400, integer: true, label: '续期时长(秒)' });
        return { body: await driver.extendSession(key, accountId, bySec, 'additive') };
      } catch (err) { return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } }; }
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/sessions/set-auto-stop',
    handler: async (req) => {
      const body = (req.body ?? {}) as { sessionName?: unknown; endpoint?: unknown; accountId?: unknown; inSec?: unknown };
      const key = (typeof body.endpoint === 'string' && body.endpoint.trim()) || (typeof body.sessionName === 'string' && body.sessionName.trim()) || '';
      if (!key) return { status: 400, body: { ok: false, error: '缺少会话标识' } };
      try {
        const accountId = optionalAccountId(body.accountId);
        const inSec = parseFiniteNumber(body.inSec, { min: 300, max: 86_400, integer: true, label: '自动停卡时长(秒)' });
        return { body: await driver.setAutoStop(key, accountId, inSec) };
      } catch (err) { return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } }; }
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/sessions/cancel-auto-stop',
    handler: async (req) => {
      const body = (req.body ?? {}) as { sessionName?: unknown; endpoint?: unknown; accountId?: unknown };
      const key = (typeof body.endpoint === 'string' && body.endpoint.trim()) || (typeof body.sessionName === 'string' && body.sessionName.trim()) || '';
      if (!key) return { status: 400, body: { ok: false, error: '缺少会话标识' } };
      try { return { body: await driver.cancelAutoStop(key, optionalAccountId(body.accountId)) }; } catch (err) {
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }
    },
  });

  // --- OpenSSH Port Forwarding ---
  ctx.registerRoute({
    method: 'POST', path: '/forward',
    handler: async (req) => {
      const body = (req.body ?? {}) as { sessionName?: unknown; accountId?: unknown; remotePort?: unknown; localPort?: unknown; healthPath?: unknown };
      if (typeof body.sessionName !== 'string' || !isValidSessionName(body.sessionName.trim())) return { status: 400, body: { ok: false, error: '无效的 sessionName' } };
      try {
        const accountId = optionalAccountId(body.accountId);
        const remotePort = parseFiniteNumber(body.remotePort, { min: 1, max: 65535, integer: true, label: '云端端口' });
        const localPort = body.localPort === undefined || body.localPort === null || body.localPort === ''
          ? remotePort : parseFiniteNumber(body.localPort, { min: 1, max: 65535, integer: true, label: '本机端口' });
        const healthPath = assertOptionalHealthPath(body.healthPath);
        const fwd = await driver.openPortForward(
          { id: body.sessionName.trim(), name: body.sessionName.trim(), providerId: ctx.pluginId, accountId, hardware: 'GPU', status: 'running' },
          remotePort, localPort, healthPath,
        );
        return { body: { ok: true, forward: fwd } };
      } catch (err) { return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } }; }
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/close-forward',
    handler: async (req) => {
      const body = (req.body ?? {}) as { localPort?: unknown };
      let port: number;
      try { port = parseFiniteNumber(body.localPort, { min: 1, max: 65535, integer: true, label: '本地端口' }); } catch (err) {
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }
      await driver.closePortForward(port);
      return { body: { ok: true } };
    },
  });

  // --- Quick Command Execution ---
  ctx.registerRoute({
    method: 'POST', path: '/exec',
    handler: async (req) => {
      const body = (req.body ?? {}) as { sessionName?: unknown; accountId?: unknown; language?: unknown; code?: unknown; timeoutSec?: unknown };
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
      } catch (err) { return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } }; }
      const res = await driver.exec(
        { id: body.sessionName.trim(), name: body.sessionName.trim(), providerId: ctx.pluginId, accountId, hardware: 'GPU', status: 'running' },
        body.code, { timeoutMs: timeoutSec * 1000, signal: req.signal }, body.language === 'python' ? 'python' : 'bash',
      );
      return { body: res };
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/exec/cancel',
    handler: async (req) => {
      const body = (req.body ?? {}) as { runId?: unknown };
      if (typeof body.runId !== 'string' || !body.runId.trim()) return { status: 400, body: { ok: false, error: '缺少 runId' } };
      return { body: { ok: await driver.cancelExec(body.runId.trim()) } };
    },
  });

  // --- 15 Guard & Provisioning Defaults ---
  ctx.registerRoute({ method: 'GET', path: '/defaults', handler: () => ({ body: { defaults: driver.getDefaults() } }) });
  ctx.registerRoute({ method: 'PUT', path: '/defaults', handler: (req) => ({ body: { ok: true, defaults: driver.updateDefaults((req.body ?? {}) as Partial<ColabDefaults>) } }) });
  ctx.registerRoute({ method: 'POST', path: '/defaults/reset', handler: () => ({ body: { ok: true, defaults: driver.resetDefaults() } }) });
}

export default defineServerPlugin({
  activate(ctx: PluginContext) {
    const driver = new WslColabDriver({
      providerId: ctx.pluginId, pluginRootDir: ctx.rootDir, dataDir: ctx.dataDir,
      getDistro: () => ctx.settings.get<string>('wslDistro', 'Ubuntu-24.04').trim() || 'Ubuntu-24.04',
      getColabPath: () => ctx.settings.get<string>('colabPath', '').trim(),
      getPythonPath: () => ctx.settings.get<string>('colabPython', '').trim(),
      getProxyUrl: () => ctx.settings.get<string>('proxyUrl', '').trim(),
      onChanged: () => ctx.events.emit({ type: 'compute.changed', providerId: ctx.pluginId }),
      onNotify: (level, title, body) => ctx.events.emit({ type: 'notification', level, title, body }),
    });
    ctx.subscriptions.push({ dispose: () => driver.dispose() });
    ctx.subscriptions.push(ctx.events.on('settings.changed', (ev) => { if (ev.scope === ctx.pluginId) driver.onSettingsChanged(); }));
    const provider = createColabComputeProvider(ctx, driver);
    provider.inspectLocalTools = signal => inspectLocalTools(ctx.settings, signal);
    ctx.registry.registerComputeProvider(provider);
    registerColabRoutes(ctx, driver);
  },
});
