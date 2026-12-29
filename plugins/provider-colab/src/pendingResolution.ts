import { isValidTierName } from './accountRouter.js';
import type { AccountStore } from './accountStore.js';
import type { ColabLedgerStore } from './ledger.js';
import { isG4Tier } from './sessionProtection.js';
import { fetchAccountAssignments, lookupEndpointInAccountStateFile, reconcilePendingAllocations } from './pendingReconcile.js';
import type { runWslScript } from './wslTransport.js';

export type PendingResolution = { id: string; action: 'adopt' | 'confirm_ended' };
type ResolutionResult = { ok: true } | { ok: false; error: string };

export async function resolvePendingAllocation(
  deps: { ledger: ColabLedgerStore; accounts: AccountStore; distro: string; execWsl?: typeof runWslScript },
  input: PendingResolution,
): Promise<ResolutionResult> {
  const found = deps.ledger.findPendingAllocation({ id: input.id });
  if (!found) return { ok: false, error: '待核对记录已变更，请重新刷新' };

  const report = await reconcilePendingAllocations({ ...deps, accountId: found.accountId });
  const item = report.items.find((entry) => entry.record.id === input.id);
  if (!item || item.state === 'query_failed') return { ok: false, error: '无法核验该账号的远端会话' };

  if (input.action === 'confirm_ended') {
    if (item.state !== 'not_seen_remote') return { ok: false, error: '云端仍有匹配或疑似会话，暂不能清除记录' };
    const current = deps.ledger.findPendingAllocation({ id: input.id });
    if (!current || current.updatedAtMs !== item.record.updatedAtMs || current.endpoint !== item.record.endpoint) {
      return { ok: false, error: '待核对记录已变更，请重新刷新' };
    }
    return deps.ledger.clearPendingAllocation({ id: input.id }) ? { ok: true } : { ok: false, error: '记录已变更' };
  }

  const endpoint = item.matchedEndpoint;
  if (!endpoint || item.state !== 'matched_remote') return { ok: false, error: '尚没有可确认身份的远端会话' };
  const rec = item.record;
  const stateEp = await lookupEndpointInAccountStateFile(deps.distro, rec.accountId, rec.sessionName, deps.execWsl).catch(() => null);
  const previouslyVerifiedG4 = rec.reason.startsWith('g4_') && !stateEp;
  if (stateEp !== endpoint && !previouslyVerifiedG4) return { ok: false, error: '账号状态文件未确认该会话的归属' };
  const remote = await fetchAccountAssignments(deps.accounts, rec.accountId).catch(() => null);
  const assignment = remote?.ok ? remote.list.find((entry) => entry.endpoint === endpoint) : undefined;
  const current = deps.ledger.findPendingAllocation({ id: input.id });
  if (!assignment || !current || current.endpoint !== endpoint || current.updatedAtMs !== rec.updatedAtMs) {
    return { ok: false, error: '云端会话或待核对记录已变更' };
  }
  if (deps.ledger.getManaged(endpoint, rec.accountId)) return { ok: false, error: '该端点已关联另一条纳管记录' };

  const hardware = isG4Tier(assignment.accelerator, assignment.variant) ? 'G4' : assignment.accelerator?.trim().toUpperCase();
  if (!isValidTierName(hardware)) return { ok: false, error: '远端会话的硬件档位无法核实' };
  deps.ledger.upsertManaged({
    name: rec.sessionName, accountId: rec.accountId, endpoint, hardware, highMem: /high.?mem/i.test(assignment.variant), reused: true,
    startedAtMs: rec.createdAtMs, policy: {
      maxRuntimeSec: null, idleTimeoutSec: null, maxSpendCu: null, minBalanceCu: null, winddownGraceSec: 300,
    }, autoStopAtMs: null, watchdogArmed: false, driveMounted: false, estimatedSpendCu: 0,
    lastSpendTickMs: Date.now(), idempotencyKey: rec.idempotencyKey,
    guardWarnings: ['对账采纳的会话保留原运行状态，未启用自动停卡'],
  }, { id: input.id });
  return { ok: true };
}
