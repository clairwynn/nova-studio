import { VALID_GPU_TIERS, type GpuTier } from '@stelaxis/plugin-sdk';
import { hardwareRateKey } from './ledger.js';
import { PUBLISHED_RATES_CU_PER_HOUR } from './usageTracker.js';
import { isValidAccountId } from './validators.js';
import { coversAllocation } from './allocationBudget.js';

export {
  AccountCooldownTracker,
  DEFAULT_COOLDOWN_412_MS,
  DEFAULT_COOLDOWN_503_MS,
  type AccountCooldownEntry,
  type AccountCooldownKind,
} from './accountCooldown.js';

export type AccountRejectCode =
  | 'excluded'
  | 'auth_invalid'
  | 'cooldown'
  | 'concurrency_full'
  | 'balance_unknown'
  | 'balance_insufficient';

export interface AccountRoutingCandidate {
  id: string;
  balanceCu: number | null;
  activeSessions: number;
  cooldownUntilMs?: number;
  usageStale?: boolean;
  authInvalid?: boolean;
}

export interface AccountRoutingInput {
  accounts: AccountRoutingCandidate[];
  minBalanceCu: number;
  estimatedCu?: number;
  maxConcurrentPerAccount: number;
  preferredAccountId?: string;
  nowMs?: number;
  excludeAccountIds?: readonly string[];
  stickyPreferred?: boolean;
}

export interface AccountRoutingRejection {
  id: string;
  code: AccountRejectCode;
}

export interface AccountRoutingResult {
  accountId: string | null;
  switched: boolean;
  reason: string;
  rejected?: AccountRoutingRejection[];
}

const REJECT_LABELS: Record<AccountRejectCode, string> = {
  excluded: '已尝试过且本次跳过',
  auth_invalid: '凭据失效',
  cooldown: '处于冷却期',
  concurrency_full: '已达并发会话上限',
  balance_unknown: 'CU 余额未知或已过期',
  balance_insufficient: 'CU 余额低于或等于保底下限',
};

function formatCu(balanceCu: number | null): string {
  return typeof balanceCu === 'number' && Number.isFinite(balanceCu) ? `${balanceCu.toFixed(1)} CU` : '未知';
}

function isKnownFiniteBalance(balanceCu: number | null): balanceCu is number {
  return typeof balanceCu === 'number' && Number.isFinite(balanceCu) && balanceCu >= 0;
}

export function getTierRecommendedMinBalanceCu(tier: GpuTier, measuredRate?: number | null): number {
  const key = hardwareRateKey(tier, false);
  const rate =
    typeof measuredRate === 'number' && Number.isFinite(measuredRate) && measuredRate > 0
      ? measuredRate
      : (PUBLISHED_RATES_CU_PER_HOUR[key] ?? 1.5);
  return Math.round((rate / 6) * 100) / 100;
}

export function parseAccountRoutingInput(raw: unknown): AccountRoutingInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('路由输入必须是对象');
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.accounts)) {
    throw new Error('accounts 必须是数组');
  }
  const accounts: AccountRoutingCandidate[] = obj.accounts.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`accounts[${idx}] 必须是对象`);
    }
    const c = item as Record<string, unknown>;
    if (!isValidAccountId(c.id)) throw new Error(`accounts[${idx}].id 无效`);
    const balanceCu = c.balanceCu;
    if (balanceCu !== null && (typeof balanceCu !== 'number' || !isKnownFiniteBalance(balanceCu))) {
      throw new Error(`accounts[${idx}].balanceCu 必须是非负有限数字或 null`);
    }
    const activeSessions = Number(c.activeSessions);
    if (!Number.isInteger(activeSessions) || activeSessions < 0) {
      throw new Error(`accounts[${idx}].activeSessions 必须是非负整数`);
    }
    let cooldownUntilMs: number | undefined;
    if (c.cooldownUntilMs !== undefined) {
      if (typeof c.cooldownUntilMs !== 'number' || !Number.isFinite(c.cooldownUntilMs) || c.cooldownUntilMs < 0) {
        throw new Error(`accounts[${idx}].cooldownUntilMs 必须是非负有限数字`);
      }
      cooldownUntilMs = c.cooldownUntilMs;
    }
    return {
      id: c.id,
      balanceCu,
      activeSessions,
      cooldownUntilMs,
      usageStale: typeof c.usageStale === 'boolean' ? c.usageStale : undefined,
      authInvalid: typeof c.authInvalid === 'boolean' ? c.authInvalid : undefined,
    };
  });

  const minBalanceCu = Number(obj.minBalanceCu);
  if (!Number.isFinite(minBalanceCu) || minBalanceCu < 0) throw new Error('minBalanceCu 必须是非负有限数字');
  let estimatedCu: number | undefined;
  if (obj.estimatedCu !== undefined) {
    const parsedEst = Number(obj.estimatedCu);
    if (!Number.isFinite(parsedEst) || parsedEst < 0) throw new Error('estimatedCu 必须是非负有限数字');
    estimatedCu = parsedEst;
  }
  const maxConcurrentPerAccount = Number(obj.maxConcurrentPerAccount);
  if (!Number.isInteger(maxConcurrentPerAccount) || maxConcurrentPerAccount < 1 || maxConcurrentPerAccount > 8) {
    throw new Error('maxConcurrentPerAccount 必须是 1-8 的整数');
  }
  let preferredAccountId: string | undefined;
  if (obj.preferredAccountId !== undefined) {
    if (!isValidAccountId(obj.preferredAccountId)) throw new Error('preferredAccountId 无效');
    preferredAccountId = obj.preferredAccountId;
  }
  let nowMs: number | undefined;
  if (obj.nowMs !== undefined) {
    if (typeof obj.nowMs !== 'number' || !Number.isFinite(obj.nowMs) || obj.nowMs < 0) {
      throw new Error('nowMs 必须是非负有限数字');
    }
    nowMs = obj.nowMs;
  }
  const excludeAccountIds = Array.isArray(obj.excludeAccountIds)
    ? obj.excludeAccountIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : undefined;

  return {
    accounts,
    minBalanceCu,
    estimatedCu,
    maxConcurrentPerAccount,
    preferredAccountId,
    nowMs,
    excludeAccountIds,
    stickyPreferred: typeof obj.stickyPreferred === 'boolean' ? obj.stickyPreferred : undefined,
  };
}

export function selectBestAccount(input: AccountRoutingInput): AccountRoutingResult {
  if (!Array.isArray(input.accounts) || input.accounts.length === 0) {
    return { accountId: null, switched: false, reason: '未配置任何可用 Google 账号', rejected: [] };
  }

  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const minBalanceCu =
    typeof input.minBalanceCu === 'number' && Number.isFinite(input.minBalanceCu) && input.minBalanceCu >= 0
      ? input.minBalanceCu
      : 0;
  const estimatedCu =
    typeof input.estimatedCu === 'number' && Number.isFinite(input.estimatedCu) && input.estimatedCu >= 0
      ? input.estimatedCu
      : 0;
  const maxConcurrent =
    typeof input.maxConcurrentPerAccount === 'number' && Number.isFinite(input.maxConcurrentPerAccount)
      ? Math.floor(input.maxConcurrentPerAccount)
      : 0;
  const preferredId =
    typeof input.preferredAccountId === 'string' && input.preferredAccountId.trim().length > 0
      ? input.preferredAccountId.trim()
      : undefined;
  const excludeSet = new Set(input.excludeAccountIds ?? []);
  const stickyPreferred = input.stickyPreferred !== false;

  const eligible: AccountRoutingCandidate[] = [];
  const rejected: AccountRoutingRejection[] = [];

  for (const acc of input.accounts) {
    if (typeof acc.id !== 'string' || acc.id.trim().length === 0) continue;
    if (excludeSet.has(acc.id)) {
      rejected.push({ id: acc.id, code: 'excluded' });
      continue;
    }
    if (acc.authInvalid === true) {
      rejected.push({ id: acc.id, code: 'auth_invalid' });
      continue;
    }
    if (typeof acc.cooldownUntilMs === 'number' && Number.isFinite(acc.cooldownUntilMs) && acc.cooldownUntilMs > nowMs) {
      rejected.push({ id: acc.id, code: 'cooldown' });
      continue;
    }
    if (!Number.isFinite(acc.activeSessions) || acc.activeSessions < 0 || acc.activeSessions >= maxConcurrent) {
      rejected.push({ id: acc.id, code: 'concurrency_full' });
      continue;
    }
    const balance = acc.balanceCu;
    const balanceUnknown = !isKnownFiniteBalance(balance) || acc.usageStale === true;
    if (balanceUnknown) {
      rejected.push({ id: acc.id, code: 'balance_unknown' });
      continue;
    }
    if (isKnownFiniteBalance(balance) && !coversAllocation(balance, minBalanceCu, estimatedCu)) {
      rejected.push({ id: acc.id, code: 'balance_insufficient' });
      continue;
    }
    eligible.push(acc);
  }

  if (eligible.length === 0) {
    const uniqueReasons = Array.from(new Set(rejected.map((r) => REJECT_LABELS[r.code])));
    const detail = uniqueReasons.length > 0 ? uniqueReasons.join('、') : '无健康候选账号';
    return { accountId: null, switched: false, reason: `暂无可用健康账号：${detail}`, rejected };
  }

  if (stickyPreferred && preferredId) {
    const kept = eligible.find((a) => a.id === preferredId);
    if (kept) {
      return {
        accountId: kept.id,
        switched: false,
        reason: `当前账号 ${kept.id} 健康且余额充足（${formatCu(kept.balanceCu)}），保持不变`,
        rejected,
      };
    }
  }

  eligible.sort((a, b) => {
    const aBal = isKnownFiniteBalance(a.balanceCu) ? a.balanceCu : null;
    const bBal = isKnownFiniteBalance(b.balanceCu) ? b.balanceCu : null;
    if ((aBal !== null) !== (bBal !== null)) return aBal !== null ? -1 : 1;
    if (a.activeSessions !== b.activeSessions) return a.activeSessions - b.activeSessions;
    if (aBal !== null && bBal !== null && aBal !== bBal) return bBal - aBal;
    const aPref = preferredId !== undefined && a.id === preferredId;
    const bPref = preferredId !== undefined && b.id === preferredId;
    if (aPref !== bPref) return aPref ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  const selected = eligible[0]!;
  const switched = Boolean(preferredId && selected.id !== preferredId);
  const reason = switched
    ? `已选择更优健康账号 ${selected.id}（${formatCu(selected.balanceCu)}，活跃会话 ${selected.activeSessions}）`
    : `已选择最优健康账号 ${selected.id}（${formatCu(selected.balanceCu)}，活跃会话 ${selected.activeSessions}）`;

  return { accountId: selected.id, switched, reason, rejected };
}

export function isValidTierName(raw: unknown): raw is GpuTier {
  return typeof raw === 'string' && (VALID_GPU_TIERS as readonly string[]).includes(raw);
}
