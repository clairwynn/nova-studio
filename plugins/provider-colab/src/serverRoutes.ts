import { z } from 'zod';
import { registerPendingRoutes } from './pendingRoutes.js';
import type { PluginContext } from '@stelaxis/plugin-sdk';
import type { ColabDriver } from './driver.js';
import { buildPoolSummary } from './driverPool.js';
import { withLockOwners } from './sessionOwnership.js';
import { parseAutoSelectPayload } from './routeValidators.js';
import { isValidAccountId } from './validators.js';
import type { CliInstallMethod } from './wslHost.js';

export function registerCoreAndAccountRoutes(ctx: PluginContext, driver: ColabDriver): void {
  registerPendingRoutes(ctx, driver);
  // --- Core Overview, Pool Summary & Full Workspace State ---
  ctx.registerRoute({
    method: 'GET',
    path: '/overview',
    handler: async (req) => {
      const fresh = req.query.fresh === '1';
      const local = !fresh && driver.getKnownEmptySessionsOverview?.();
      return { body: withLockOwners(ctx, local || await driver.getOverview(fresh)) };
    },
  });
  ctx.registerRoute({
    method: 'GET',
    path: '/pool-summary',
    handler: async (req) => {
      const fresh = req.query.fresh === '1';
      // The top bar is present on every page. A verified empty profile has no cloud balance to fetch.
      if (!fresh && driver.getKnownEmptySessionsOverview?.()) return { body: {
        ready: false, totalBalanceCu: null, balanceState: 'unknown', balanceUpdatedAt: null,
        burnRatePerHour: null, activeSessionsCount: 0, activeTunnelsCount: 0, accountsCount: 0,
        proxyMode: 'unchecked', activeAccountEmail: null, activeAccountId: null, activeAccountBalanceCu: null,
        issueSummary: '尚未配置云端账号',
      } };
      return { body: await driver.getPoolSummary(fresh) };
    },
  });
  ctx.registerRoute({
    method: 'GET',
    path: '/state',
    handler: async (req) => {
      const fresh = req.query.fresh === '1';
      const environment = await driver.getEnvironment(fresh);
      const overview = withLockOwners(ctx, await driver.getOverview(fresh));
      const slotStatus = environment.cliOk ? driver.getCachedSlotStatus() ?? (await driver.getSlotStatus(fresh)) : null;
      const poolSummary = buildPoolSummary({ env: environment, overview, slotStatus });
      return {
        body: {
          environment,
          overview,
          poolSummary,
          slotStatus,
          cooldowns: driver.getActiveCooldowns(),
          pendingOAuth: driver.getPendingOAuth(),
          cliInstall: driver.getCliInstallState(),
          activeProvisions: driver.listActiveProvisions(),
          pendingAllocations: driver.listPendingAllocations?.() ?? [],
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
    handler: async (req) => {
      const input = z.object({ action: z.enum(['apply', 'rollback']).optional() }).strict().safeParse(req.body ?? {});
      if (!input.success) return { status: 400, body: { ok: false, error: '补丁操作无效' } };
      if (driver.listActiveProvisions().length || driver.getCliInstallState().running) {
        return { status: 409, body: { ok: false, error: '正在安装 CLI 或申请算力，请待当前操作结束' } };
      }
      return { body: await driver.reapplyPatches(input.data.action) };
    },
  });

  // --- Accounts, Smart Auto-Select & OAuth ---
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
    path: '/accounts/auto-select',
    handler: async (req) => {
      let opts;
      try {
        opts = parseAutoSelectPayload(req.body);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { status: 400, body: { ok: false, accountId: null, switched: false, reason: msg, error: msg } };
      }
      const res = await driver.autoSelectAccount(opts);
      const { status, ...payload } = res;
      return { status, body: payload };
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
}
