import { computeSessionKey, type ComputeOverview, type PortForwardInfo } from '@stelaxis/plugin-sdk';
import type { AccountStore, SavedAccountMeta } from './accountStore.js';
import { accountState } from './balances.js';
import type { AutoSelectAccountResult } from './driverPool.js';
import type { ColabDriver, WslColabDriverOpts } from './driverTypes.js';
import { notifyProvisionObserver } from './provisionObserver.js';
import { protectsSession } from './sessionProtection.js';
import type { ColabTunnelManager } from './tunnelManager.js';
import type { UsageTracker } from './usageTracker.js';

export interface AutomaticSwitch { before?: ComputeOverview; allowCloseTunnels?: boolean }
interface SwitchDeps {
  driver: Pick<ColabDriver, 'getOverview' | 'getCachedSlotStatus'> & {
    listPendingAllocations(): readonly { accountId: string }[];
  };
  accounts: Pick<AccountStore, 'listSaved' | 'getActiveAccountId' | 'switchAccount' | 'isOAuthInProgress'>;
  opts: Pick<WslColabDriverOpts, 'providerId' | 'onChanged' | 'getSessionReleaseHold' | 'getSessionLockOwner'>;
  tunnels: Pick<ColabTunnelManager, 'list' | 'closeAll'>;
  usage: Pick<UsageTracker, 'buildAccountsAndSessions'>;
  invalidate(): void;
}

class SwitchCheckError extends Error {
  constructor(readonly switched: boolean, message = '无法核实当前账号或云端会话，已暂停切换') {
    super(message);
  }
}

/** Only messages produced by these checks are safe for the HTTP response. */
export function switchFailure(error: unknown): AutoSelectAccountResult {
  if (!(error instanceof SwitchCheckError)) throw error;
  return { ok: false, status: 409, accountId: null, switched: error.switched, reason: error.message, error: error.message };
}

function sameIdentity(account: { id: string; email?: string } | undefined, target: SavedAccountMeta): boolean {
  return account?.id === target.id && account.email?.toLowerCase() === target.email.toLowerCase();
}

function verifyView(deps: SwitchDeps, view: ComputeOverview, expected: string | null, target: SavedAccountMeta, checkBalance: boolean) {
  const slot = deps.driver.getCachedSlotStatus();
  const active = view.accounts.filter(a => a.active);
  const targets = view.accounts.filter(a => a.id === target.id || a.email?.toLowerCase() === target.email.toLowerCase());
  const account = targets[0];
  const saved = deps.accounts.listSaved().filter(a => a.id === target.id || a.email.toLowerCase() === target.email.toLowerCase());
  if (view.providerId !== deps.opts.providerId || !view.connected || view.error || view.sessionsFresh !== true ||
      !Array.isArray(view.sessions) || !Array.isArray(view.forwards) || deps.accounts.isOAuthInProgress() ||
      !slot?.ok || !slot.keyringAvailable || slot.unadoptedEmail || slot.hasToken !== Boolean(expected) ||
      slot.activeAccountId !== expected || deps.accounts.getActiveAccountId() !== expected ||
      (view.activeAccountId ?? null) !== expected || active.length !== (expected ? 1 : 0) ||
      saved.length !== 1 || !sameIdentity(saved[0], target) || targets.length !== 1 || !account || !sameIdentity(account, target)) {
    throw new SwitchCheckError(false);
  }
  if (expected && (!view.canMutate || active[0]?.id !== expected || !active[0].email ||
      view.activeAccountEmail?.toLowerCase() !== active[0].email.toLowerCase() ||
      (slot.slotEmail && slot.slotEmail.toLowerCase() !== active[0].email.toLowerCase()))) throw new SwitchCheckError(false);
  if (expected === target.id && (!account.active || slot.emailError ||
      slot.slotEmail?.toLowerCase() !== target.email.toLowerCase())) throw new SwitchCheckError(false);
  if (view.sessions.some(s => s.providerId !== view.providerId || !s.endpoint || !s.accountId ||
      !view.accounts.some(a => a.id === s.accountId && (!s.accountEmail || a.email === s.accountEmail)))) {
    throw new SwitchCheckError(false);
  }
  if (checkBalance && (account.authInvalid || accountState(account) !== 'known')) {
    throw new SwitchCheckError(false, '目标账号的授权或余额尚未核实，已暂停切换');
  }
}

const sameTunnel = (a: PortForwardInfo, b: PortForwardInfo) =>
  a.id === b.id && a.localPort === b.localPort && a.remotePort === b.remotePort &&
  a.accountId === b.accountId && a.sessionName === b.sessionName;

function checkPending(deps: SwitchDeps, view: ComputeOverview, from: string | null, to: string) {
  if ([...(view.pendingAllocations ?? []), ...deps.driver.listPendingAllocations()].some(
    item => !item.accountId || item.accountId === from || item.accountId === to,
  )) throw new SwitchCheckError(false, '账号有待核实的算力分配，已暂停自动切换');
}

export async function switchVerified(deps: SwitchDeps, targetId: string, automatic?: AutomaticSwitch): Promise<SavedAccountMeta> {
  const { accounts, driver, tunnels, opts } = deps;
  const matches = accounts.listSaved().filter(a => a.id === targetId || a.email === targetId);
  const target = matches[0];
  if (matches.length !== 1 || !target?.id || !target.email?.trim()) throw new SwitchCheckError(false);
  const initial = accounts.getActiveAccountId();
  const allowed = !automatic || automatic.allowCloseTunnels === true ? tunnels.list() : [];
  const before = automatic?.before ?? await driver.getOverview(true);
  const from = before.activeAccountId ?? null;
  if (initial && initial !== from) throw new SwitchCheckError(false);
  if (automatic) checkPending(deps, before, from, target.id);
  verifyView(deps, before, from, target, Boolean(automatic) || from === target.id);
  if (from === target.id) return target;

  const checkOutgoing = () => {
    verifyView(deps, before, from, target, Boolean(automatic));
    if (automatic) checkPending(deps, before, from, target.id);
    for (const session of [...before.sessions, ...deps.usage.buildAccountsAndSessions().sessions]) {
      if (session.status === 'stopped' || (session.accountId && session.accountId !== from)) continue;
      if (!session.accountId || session.providerId !== opts.providerId || !session.endpoint || protectsSession(session) ||
          session.releaseHold || session.lockOwner || opts.getSessionReleaseHold?.(session) ||
          opts.getSessionLockOwner?.(computeSessionKey(session))) {
        throw new SwitchCheckError(false, '当前账号仍有受保护或占用中的会话，已暂停切换');
      }
    }
    const live = tunnels.list();
    if (live.some(t => !from || t.accountId !== from || !allowed.some(a => sameTunnel(a, t)))) {
      throw new SwitchCheckError(false, '存在未确认关闭的隧道，已暂停切换');
    }
    return live.length;
  };
  checkOutgoing();
  // AccountStore invokes this callback inside its slot write lock. Do not nest a live
  // refresh in the lock: it can run a cost-guard round which needs a slot read lock.
  const receipt = await accounts.switchAccount(target.id, async () => {
    if (checkOutgoing()) {
      await tunnels.closeAll();
      if (checkOutgoing()) throw new SwitchCheckError(false, '端口转发尚未关闭，已暂停切换');
    }
  });
  deps.invalidate();
  try {
    const after = await driver.getOverview(true);
    if (!sameIdentity(receipt, target)) throw new SwitchCheckError(false);
    verifyView(deps, after, target.id, target, true);
    if (automatic) checkPending(deps, after, from, target.id);
    return receipt;
  } catch {
    deps.invalidate();
    throw new SwitchCheckError(true, '账号已切换，但刷新后未能核实目标账号、余额或会话。本次申请已暂停，请刷新算力池后重试。');
  } finally {
    notifyProvisionObserver(() => opts.onChanged());
  }
}
