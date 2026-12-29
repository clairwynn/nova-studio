import { z } from 'zod';
import type { PluginContext } from '@stelaxis/plugin-sdk';
import type { ColabDriver } from './driverTypes.js';
import { isValidAccountId } from './validators.js';

const reconcile = z.object({ accountId: z.string().refine(isValidAccountId).optional() }).strict();
const resolution = z.object({
  id: z.string().trim().min(1).max(512),
  action: z.enum(['adopt', 'confirm_ended']),
}).strict();

export function registerPendingRoutes(ctx: PluginContext, driver: ColabDriver): void {
  ctx.registerRoute({
    method: 'GET', path: '/pending-allocations',
    handler: () => ({ body: { pendingAllocations: driver.listPendingAllocations?.() ?? [] } }),
  });
  ctx.registerRoute({
    method: 'POST', path: '/pending-allocations/reconcile',
    handler: async (req) => {
      const input = reconcile.safeParse(req.body ?? {});
      if (!input.success) return { status: 400, body: { ok: false, error: '账号标识无效' } };
      if (!driver.reconcilePendingAllocations) return { status: 501, body: { ok: false, error: '当前驱动不支持对账' } };
      return { body: await driver.reconcilePendingAllocations(input.data.accountId) };
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/pending-allocations/clear',
    handler: async (req) => {
      const input = resolution.safeParse(req.body);
      if (!input.success) return { status: 400, body: { ok: false, error: '待核对记录或处理方式无效' } };
      if (!driver.resolvePendingAllocation) return { status: 501, body: { ok: false, error: '当前驱动不支持处理待核对记录' } };
      const result = await driver.resolvePendingAllocation(input.data);
      return { status: result.ok ? 200 : 409, body: result };
    },
  });
}
