import { z } from 'zod';
import { registerPendingRoutes } from './pendingRoutes.js';
import type { PluginContext } from '@stelaxis/plugin-sdk';
import type { ColabDriver } from './driver.js';
import { buildPoolSummary } from './driverPool.js';
import { withLockOwners } from './sessionOwnership.js';
import { parseAutoSelectPayload } from './routeValidators.js';
import { switchFailure } from './verifiedSwitch.js';
import { accountAlias, accountWrite, emptyWrite, installWrite, invalidWrite, oauthCode, oauthOptions } from './writeSchemas.js';

const autoSelectWrite = z
  .record(z.unknown(), { invalid_type_error: '请求体必须是 JSON 对象' })
  .nullish()
  .transform((raw, zCtx) => {
    try {
      return parseAutoSelectPayload(raw);
    } catch (err) {
      zCtx.addIssue({ code: z.ZodIssueCode.custom, message: err instanceof Error ? err.message : String(err) });
      return z.NEVER;
    }
  });

export function registerCoreAndAccountRoutes(ctx: PluginContext, driver: ColabDriver): void {
  registerPendingRoutes(ctx, driver);
  // --- Core Overview, Pool Summary & Full Workspace State ---
  ctx.registerRoute({
    method: 'GET',
    path: '/overview',
    handler: async (req) => {
      const fresh = req.query.fresh === '1';
      const local = !fresh && driver.getKnownEmptySessionsOverview?.();
      return { body: withLockOwners(ctx, local || await driver.getOverview(fresh), driver.listPendingAllocations?.()) };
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
      const overview = withLockOwners(ctx, await driver.getOverview(fresh), driver.listPendingAllocations?.());
      const environment = await driver.getEnvironment(false);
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
      const input = installWrite.safeParse(req.body ?? {});
      return input.success ? { body: { ok: true, state: await driver.startCliInstall(input.data.method) } } : invalidWrite('安装方式无效');
    },
  });
  ctx.registerRoute({
    method: 'POST',
    path: '/install-cli/cancel',
    handler: (req) => {
      const input = emptyWrite.safeParse(req.body ?? {});
      if (!input.success) return invalidWrite();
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
    handler: async (req) => {
      const input = emptyWrite.safeParse(req.body ?? {});
      if (!input.success) return invalidWrite();
      return { body: { ok: true, account: await driver.adoptCliAccount() } };
    },
  });
  ctx.registerRoute({
    method: 'POST',
    path: '/accounts/clear-legacy',
    handler: async (req) => {
      const input = emptyWrite.safeParse(req.body ?? {});
      if (!input.success) return invalidWrite();
      await driver.clearLegacyToken();
      return { body: { ok: true } };
    },
  });
  ctx.registerRoute({
    method: 'POST',
    path: '/accounts/oauth/start',
    handler: async (req) => {
      const input = oauthOptions.safeParse(req.body ?? {});
      if (!input.success) return invalidWrite('授权参数无效');
      return { body: { ok: true, state: await driver.startOAuthLogin(input.data) } };
    },
  });
  ctx.registerRoute({
    method: 'POST',
    path: '/accounts/oauth/submit',
    handler: async (req) => {
      const input = oauthCode.safeParse(req.body);
      if (!input.success) return invalidWrite('请填写有效的 Google 授权码');
      return { body: { ok: true, account: await driver.submitOAuthCode(input.data.code) } };
    },
  });
  ctx.registerRoute({
    method: 'POST',
    path: '/accounts/oauth/cancel',
    handler: async (req) => {
      const input = emptyWrite.safeParse(req.body ?? {});
      if (!input.success) return invalidWrite();
      await driver.cancelOAuthLogin();
      return { body: { ok: true } };
    },
  });
  ctx.registerRoute({
    method: 'POST',
    path: '/accounts/switch-preview',
    handler: (req) => {
      const input = accountWrite.safeParse(req.body);
      if (!input.success) return invalidWrite('账号标识无效');
      return { body: { ok: true, impact: driver.previewSwitchImpact(input.data.accountId) } };
    },
  });
  ctx.registerRoute({
    method: 'POST',
    path: '/accounts/auto-select',
    handler: async (req) => {
      const input = autoSelectWrite.safeParse(req.body);
      if (!input.success) {
        const msg = input.error.issues[0]?.message ?? '请求参数无效';
        return { status: 400, body: { ok: false, accountId: null, switched: false, reason: msg, error: msg } };
      }
      const res = await driver.autoSelectAccount(input.data);
      const { status, ...payload } = res;
      return { status, body: payload };
    },
  });
  ctx.registerRoute({
    method: 'POST',
    path: '/switch-account',
    handler: async (req) => {
      const input = accountWrite.safeParse(req.body);
      if (!input.success) return invalidWrite('账号标识无效');
      try {
        const account = await driver.switchAccount(input.data.accountId);
        return { body: { ok: true, account, message: `已切换至 ${account.email}` } };
      } catch (error) {
        const { status, ...payload } = switchFailure(error);
        return { status, body: { ...payload, message: payload.reason } };
      }
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/accounts/rename',
    handler: (req) => {
      const input = accountAlias.safeParse(req.body);
      if (!input.success || !driver.renameAccount) return invalidWrite('账号或别名无效');
      driver.renameAccount(input.data.accountId, input.data.alias);
      return { body: { ok: true } };
    },
  });
  ctx.registerRoute({
    method: 'POST',
    path: '/accounts/remove',
    handler: async (req) => {
      const input = accountWrite.safeParse(req.body);
      if (!input.success) return invalidWrite('账号标识无效');
      await driver.removeAccount(input.data.accountId);
      return { body: { ok: true } };
    },
  });
}
