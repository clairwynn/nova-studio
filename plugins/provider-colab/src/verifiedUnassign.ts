import type { AccountStore } from './accountStore.js';
import { isG4Tier } from './sessionProtection.js';
import { parseValidGpuTier } from './validators.js';

/** Preserve the helper's endpoint-addressed RPC while binding it to this checked account and tier. */
export async function verifiedUnassign(
  accounts: AccountStore, accountId: string, endpoint: string, hardware: string, validate: () => boolean,
) {
  const activeId = accounts.getActiveAccountId();
  const tier = parseValidGpuTier(hardware);
  const deadline = Date.now() + 30_000;
  const check = () => Boolean(activeId && tier && !isG4Tier(tier) && !accounts.isOAuthInProgress?.() &&
    accounts.getActiveAccountId() === activeId && accounts.listSaved().filter(a => a.id === accountId).length === 1 &&
    Date.now() < deadline && validate());
  if (!check()) return { ok: false as const, error: { kind: 'compute_session_changed', detail: '会话或账号状态已变化' } };
  const approval = Buffer.from(JSON.stringify([tier, activeId, String(deadline)]), 'utf8');
  return accounts.callHelper('unassign', [accountId, endpoint], approval, 30_000, { check, onDispatch: () => {} });
}
