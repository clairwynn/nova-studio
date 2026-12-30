import type { ComputeSession, PluginContext } from '@stelaxis/plugin-sdk';
import type { ColabDriver } from './driverTypes.js';
import { claimManualSession } from './sessionOwnership.js';

interface TargetPayload { sessionName?: string; endpoint?: string; accountId?: string }

export async function withManualSession(
  ctx: PluginContext, driver: ColabDriver, payload: TargetPayload, label: string,
  operation: (target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>, session?: ComputeSession) => Promise<unknown>,
  changesDeadline = false,
) {
  const target = { name: payload.sessionName || payload.endpoint || '', endpoint: payload.endpoint, accountId: payload.accountId };
  const claim = await claimManualSession(ctx, driver, target, label, changesDeadline);
  if (!claim.ok) return { status: claim.status, body: claim.body };
  try {
    return { body: await operation(claim.session ?? target, claim.session) };
  } finally {
    await claim.lock?.dispose();
  }
}
