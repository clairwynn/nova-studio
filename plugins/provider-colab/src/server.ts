import { defineServerPlugin, type ComputeProvider, type ComputeSession, type PluginContext } from '@nova/plugin-sdk';
import { WslColabDriver, type ColabDriver } from './driver.js';
import { ComputeSessionChangedError } from './costGuard.js';
import { ColabLedgerStore, type ColabDefaults } from './ledger.js';
import { formatPendingAllocationBlockError, listPendingAllocations, type PendingAllocationRecord } from './pendingAllocStore.js';
import { isExplicitNonG4Hardware, isG4Tier } from './provisionerGuards.js';
import { optionalAccountId, parseStartSessionPayload } from './routeValidators.js';
import { registerCoreAndAccountRoutes } from './serverRoutes.js';
import { assertOptionalHealthPath, isValidSessionName, parseFiniteNumber } from './validators.js';

export const G4_AUTO_RELEASE_PROTECTED_CODE = 'G4_AUTO_RELEASE_PROTECTED';

export class G4ReleaseProtectedError extends Error {
  readonly code = G4_AUTO_RELEASE_PROTECTED_CODE;
  readonly sessionName: string;
  readonly endpoint?: string;
  readonly accountId?: string;
  constructor(session: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId' | 'hardware' | 'gpuName'>) {
    const label = session.endpoint ? `${session.name}（${session.endpoint}）` : session.name;
    super(`已触发 G4 提供方自动释放保护：拒绝通过自动 release() 停卡或释放 G4 会话 ${label}；如需停卡请通过人工手动停卡路由 POST /stop 确认执行`);
    this.name = 'G4ReleaseProtectedError';
    this.sessionName = session.name;
    this.endpoint = session.endpoint;
    this.accountId = session.accountId;
  }
}

type ReleaseSessionRef = Pick<ComputeSession, 'name' | 'endpoint' | 'accountId' | 'hardware' | 'gpuName'>;

function findMatchingPendingForRelease(ledger: ColabLedgerStore, session: ReleaseSessionRef, allowUnknownG4: boolean): PendingAllocationRecord | null {
  const accId = session.accountId?.trim() || undefined, ep = session.endpoint?.trim() || undefined, name = session.name?.trim() || undefined;
  if (!ep && !name) return null;
  let fallbackUnknownG4: PendingAllocationRecord | null = null;
  const all = listPendingAllocations(ledger);
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const p = all[i]!;
    if (accId && p.accountId !== accId) continue;
    if ((ep && p.endpoint === ep) || (name && (p.sessionName === name || p.endpoint === name))) return p;
    if (allowUnknownG4 && !fallbackUnknownG4 && p.endpoint === null && isG4Tier(p.hardware)) fallbackUnknownG4 = p;
  }
  return fallbackUnknownG4;
}

function inspectPersistedReleaseGuard(session: ReleaseSessionRef, dataDir?: string): { isG4: boolean; pending: PendingAllocationRecord | null } {
  if (!dataDir) return { isG4: false, pending: null };
  try {
    const ledger = new ColabLedgerStore(dataDir);
    const accId = session.accountId?.trim() || undefined;
    const keys = Array.from(new Set([session.endpoint?.trim(), session.name?.trim()].filter((k): k is string => Boolean(k))));
    let isG4 = false, managedNonG4 = false;
    for (const key of keys) {
      const managed = ledger.getManaged(key, accId);
      if (!managed) continue;
      if (isG4Tier(managed.hardware, managed.gpuName)) { isG4 = true; break; }
      managedNonG4 = true;
    }
    const pending = findMatchingPendingForRelease(ledger, session, !managedNonG4 && !isExplicitNonG4Hardware(session.hardware, session.gpuName));
    if (pending && isG4Tier(pending.hardware)) isG4 = true;
    return { isG4, pending };
  } catch { return { isG4: false, pending: null }; }
}

export function isProtectedG4ReleaseSession(session: ReleaseSessionRef, dataDir?: string): boolean {
  if (isG4Tier(session.hardware, session.gpuName)) return true;
  return inspectPersistedReleaseGuard(session, dataDir).isG4;
}

export function createColabComputeProvider(
  ctx: Pick<PluginContext, 'pluginId' | 'events'> & { dataDir?: string },
  driver: ColabDriver,
): ComputeProvider {
  return {
    id: ctx.pluginId,
    displayName: 'Google Colab（星枢原生引擎）',
    supportsAccountBoundAcquire: true,
    getOverview: async (o) => {
      const knownEmpty = o?.bypassCache && driver.getKnownEmptySessionsOverview?.();
      return knownEmpty || driver.getOverview(Boolean(o?.bypassCache));
    },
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
    releaseConfirmedSession: driver.stopConfirmedSession ? async (request) => {
      const { session } = request;
      const persisted = inspectPersistedReleaseGuard(session, ctx.dataDir);
      if (session.unmanaged || session.reused || isG4Tier(session.hardware, session.gpuName) || persisted.isG4 || persisted.pending) {
        throw new ComputeSessionChangedError();
      }
      await driver.stopConfirmedSession!(request);
    } : undefined,
    release: async (session) => {
      const persisted = inspectPersistedReleaseGuard(session, ctx.dataDir);
      if (isG4Tier(session.hardware, session.gpuName) || persisted.isG4) {
        const err = new G4ReleaseProtectedError(session);
        ctx.events.emit({ type: 'notification', level: 'warning', title: `已拦截 G4 自动释放：${session.name}`, body: err.message });
        throw err;
      }
      if (persisted.pending) {
        const msg = formatPendingAllocationBlockError(persisted.pending, session.accountId);
        ctx.events.emit({ type: 'notification', level: 'warning', title: `已拦截待核清会话自动释放：${session.name}`, body: msg });
        throw new Error(msg);
      }
      return driver.stopSession(session, 'user');
    },
    extend: async (session) => {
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
}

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
      const pre = await driver.validateStartRequest(startReq);
      if (!pre.ok) return { status: pre.status, body: { ok: false, error: pre.error } };
      void driver.acquire(startReq, () => {})
        .then((sess) => {
          ctx.events.emit({
            type: 'notification', level: 'success', title: `云卡已就绪：${sess.name}`,
            body: `${sess.gpuName || sess.hardware}${sess.vramMib ? ` · ${(sess.vramMib / 1024).toFixed(1)} GB` : ''}`,
          });
        })
        .catch((err) => {
          ctx.events.emit({ type: 'notification', level: 'error', title: '开卡未成功', body: err instanceof Error ? err.message : String(err) });
        });
      return { body: { ok: true, started: true } };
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
      await driver.stopSession({ name: sessionName || endpoint, endpoint: endpoint || undefined, accountId }, 'user');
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
    ctx.registry.registerComputeProvider(createColabComputeProvider(ctx, driver));
    registerColabRoutes(ctx, driver);
  },
});
