import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineServerPlugin, type PluginContext } from '@stelaxis/plugin-sdk';
import { WslColabDriver, type ColabDriver } from './driver.js';
import { inspectLocalTools } from './localTools.js';
import { createColabComputeProvider } from './computeProvider.js';
import { claimManualSession, withManualSession } from './sessionOwnership.js';
import { parseStartSessionPayload } from './routeValidators.js';
import { registerCoreAndAccountRoutes } from './serverRoutes.js';
import { registerExecStreamRoutes } from './execStreamRoutes.js';
import {
  autoStopWrite, closeForwardWrite, defaultsWrite, emptyWrite, execCancelWrite, execWrite, extendWrite,
  forwardWrite, invalidWrite, provisionCancelWrite, targetWrite,
} from './writeSchemas.js';
export * from './computeProvider.js';

const startSessionWrite = z
  .record(z.unknown(), { invalid_type_error: '请求体必须是 JSON 对象' })
  .nullish()
  .transform((raw, zCtx) => {
    try {
      return parseStartSessionPayload(raw);
    } catch (err) {
      zCtx.addIssue({ code: z.ZodIssueCode.custom, message: err instanceof Error ? err.message : String(err) });
      return z.NEVER;
    }
  });

export function registerColabRoutes(ctx: PluginContext, driver: ColabDriver): void {
  registerCoreAndAccountRoutes(ctx, driver);
  const manualCommands = new Map<string, AbortController>();
  registerExecStreamRoutes(ctx, driver, manualCommands);

  // --- Sessions, Provisioning & Auto-Stop Guard ---
  ctx.registerRoute({
    method: 'POST', path: '/sessions/start',
    handler: async (req) => {
      const parsed = startSessionWrite.safeParse(req.body);
      if (!parsed.success) return invalidWrite(parsed.error.issues[0]?.message || '开卡参数无效');
      const startReq = parsed.data;
      const lock = ctx.runs?.acquireGlobalGrabLock?.('manual-' + randomUUID());
      if (lock === null) return { status: 409, body: { ok: false, error: '有其他任务正在申请算力' } };
      let delegated = false;
      try {
        const pre = await driver.validateStartRequest(startReq);
        if (!pre.ok) return { status: pre.status, body: { ok: false, error: pre.error } };
        const claim = startReq.reuseSession
          ? await claimManualSession(ctx, driver, { name: startReq.reuseSession, accountId: startReq.expectedAccountId }, '复用会话', 'lock_only')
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
      const input = provisionCancelWrite.safeParse(req.body);
      return input.success ? { body: { ok: driver.cancelProvision(input.data.taskId) } } : invalidWrite('缺少有效的 taskId');
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/stop',
    handler: (req) => {
      const input = targetWrite.safeParse(req.body);
      if (!input.success) return invalidWrite('缺少有效的会话标识');
      return withManualSession(ctx, driver, input.data, '手动停卡', 'manual_stop', async (target) => {
        const confirmed = { ...target, confirmationSignal: req.signal };
        await driver.stopSession(confirmed, 'user');
        return { ok: true };
      }).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'compute_session_changed') {
          return { status: 409, body: { ok: false, code: error.code, error: '会话状态无法确认，未执行停卡' } };
        }
        throw error;
      });
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/extend',
    handler: async (req) => {
      const input = extendWrite.safeParse(req.body);
      if (!input.success) return invalidWrite('会话标识或续期时长无效');
      try {
        return await withManualSession(ctx, driver, input.data, '会话续期', 'deadline',
          (target, _session, claim) => driver.extendSession(target.endpoint || target.name, target.accountId, input.data.bySec, 'additive', claim));
      } catch (err) {
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/sessions/set-auto-stop',
    handler: async (req) => {
      const input = autoStopWrite.safeParse(req.body);
      if (!input.success) return invalidWrite('会话标识或自动停卡时长无效');
      try {
        return await withManualSession(ctx, driver, input.data, '设置自动停卡', 'deadline',
          (target, _session, claim) => driver.setAutoStop(target.endpoint || target.name, target.accountId, input.data.inSec, claim));
      } catch (err) {
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/sessions/cancel-auto-stop',
    handler: async (req) => {
      const input = targetWrite.safeParse(req.body);
      if (!input.success) return invalidWrite('缺少有效的会话标识');
      try {
        return await withManualSession(ctx, driver, input.data, '取消自动停卡', 'disarm',
          (target) => driver.cancelAutoStop(target.endpoint || target.name, target.accountId));
      } catch (err) {
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/forward',
    handler: async (req) => {
      const input = forwardWrite.safeParse(req.body);
      if (!input.success) return invalidWrite('会话名、端口或探活路径无效');
      const { remotePort, localPort, healthPath } = input.data;
      try {
        return await withManualSession(ctx, driver, input.data, '创建隧道', 'lock_only', async (target, session) => ({
          ok: true,
          forward: await driver.openPortForward(
            session ?? { ...target, id: target.name, providerId: ctx.pluginId, hardware: 'GPU', status: 'running' },
            remotePort, localPort ?? remotePort, healthPath,
          ),
        }));
      } catch (err) {
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/close-forward',
    handler: async (req) => {
      const input = closeForwardWrite.safeParse(req.body);
      if (!input.success) return invalidWrite('本机端口无效');
      await driver.closePortForward(input.data.localPort);
      return { body: { ok: true } };
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/exec',
    handler: (req) => {
      const input = execWrite.safeParse(req.body);
      if (!input.success) return invalidWrite('会话名、语言、命令或超时设置无效');
      const { code, timeoutSec, language, requestId } = input.data;
      if (requestId && manualCommands.has(requestId)) return invalidWrite('命令请求已经存在');
      const controller = new AbortController();
      if (requestId) manualCommands.set(requestId, controller);
      const signal = AbortSignal.any(req.signal ? [req.signal, controller.signal] : [controller.signal]);
      return withManualSession(ctx, driver, input.data, '快速执行', 'lock_only', (target, session) =>
        driver.exec(session ?? { ...target, id: target.name, providerId: ctx.pluginId, hardware: 'GPU', status: 'running' },
          code, { timeoutMs: timeoutSec * 1000, signal }, language))
        .finally(() => { if (requestId) manualCommands.delete(requestId); });
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/exec/cancel',
    handler: async (req) => {
      const input = execCancelWrite.safeParse(req.body);
      if (!input.success) return invalidWrite('缺少有效的 runId');
      const pending = manualCommands.get(input.data.runId);
      if (pending) { pending.abort(); return { body: { ok: true } }; }
      return { body: { ok: await driver.cancelExec(input.data.runId) } };
    },
  });
  ctx.registerRoute({ method: 'GET', path: '/defaults', handler: () => ({ body: { defaults: driver.getDefaults() } }) });
  ctx.registerRoute({
    method: 'PUT', path: '/defaults',
    handler: (req) => {
      const input = defaultsWrite.safeParse(req.body ?? {});
      return input.success ? { body: { ok: true, defaults: driver.updateDefaults(input.data) } } : invalidWrite('守卫设置超出有效范围');
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/defaults/reset',
    handler: (req) => {
      const input = emptyWrite.safeParse(req.body ?? {});
      if (!input.success) return invalidWrite();
      return { body: { ok: true, defaults: driver.resetDefaults() } };
    },
  });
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
      getSessionReleaseHold: (session) => ctx.runs?.getSessionReleaseHold?.(session),
      getSessionLockOwner: (sessionKey) => ctx.runs?.getSessionLockOwner?.(sessionKey) ?? null,
    });
    ctx.subscriptions.push({ dispose: () => driver.dispose() });
    ctx.subscriptions.push(ctx.events.on('settings.changed', (ev) => { if (ev.scope === ctx.pluginId) driver.onSettingsChanged(); }));
    const provider = createColabComputeProvider(ctx, driver);
    provider.inspectLocalTools = signal => inspectLocalTools(ctx.settings, signal);
    ctx.registry.registerComputeProvider(provider);
    registerColabRoutes(ctx, driver);
  },
});
