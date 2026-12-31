import type { PendingSwitch, PendingSwitchJournal } from './pendingSwitch.js';
import { VALID_GPU_TIERS, type ComputeAccount, type ComputeOverview, type ComputeProvider } from '@stelaxis/plugin-sdk';
import type { WorkflowNotifierPort, WorkflowQueueItem, WorkflowSettings } from './types.js';

export interface ComputeGateResult { ok: boolean; accountId?: string; blockReason?: string; lowBalance?:boolean }

const pendingSwitch = new WeakMap<ComputeProvider, PendingSwitch>();
const deny = (blockReason: string): ComputeGateResult => ({ ok: false, blockReason });
const low=(reason:string):ComputeGateResult=>({ok:false,blockReason:reason,lowBalance:true});
const accountId = (value: unknown): string => typeof value === 'string' ? value.trim() : '';
const usableBalance = (account: ComputeAccount): account is ComputeAccount & { balanceCu: number } =>
  typeof account.balanceCu === 'number' && Number.isFinite(account.balanceCu) && account.balanceCu >= 0 && account.usageStale !== true && account.stale !== true;

function inspectOverview(overview: ComputeOverview, notifier: WorkflowNotifierPort):
  { accounts: ComputeAccount[]; active: ComputeAccount & { balanceCu: number }; overview: ComputeOverview } | { blockReason: string } {
  if (!overview || typeof overview !== 'object' || !overview.connected || overview.error) {
    const detail = overview?.error?.message ? notifier.redactSensitiveText(overview.error.message) : '未连接';
    return { blockReason: '算力池状态不明，禁止盲目发车（' + detail + '）' };
  }
  if (overview.canMutate !== true) return { blockReason: '算力池当前不可写或无操作权限，禁止发车' };

  const accounts = Array.isArray(overview.accounts) ? overview.accounts : [];
  const declared = accountId(overview.activeAccountId);
  const active = declared ? accounts.find((account) => accountId(account.id) === declared)
    : accounts.length === 1 && accounts[0]?.active === true && accountId(accounts[0].id) ? accounts[0] : undefined;
  if (!active || active.active === false || accounts.filter(a => accountId(a.id) === accountId(active.id)).length !== 1 ||
      accounts.some(other => other !== active && other.active === true)) {
    return { blockReason: declared ? '当前活跃算力账号状态不明，禁止盲目发车' : '算力池当前活跃账号身份不明，禁止盲目发车' };
  }

  if(active.stale===true||active.usageStale===true)return {blockReason:'余额已过期，请刷新算力账号'};
  const total = overview.totalBalanceCu;
  if ((total !== undefined && (typeof total !== 'number' || !Number.isFinite(total) || total < 0)) || !usableBalance(active)) {
    return { blockReason: '算力账号余额未知或状态不明，禁止盲目发车' };
  }
  return { accounts, active, overview };
}

export async function inspectProviderOverview(
  provider: ComputeProvider, notifier: WorkflowNotifierPort, item: WorkflowQueueItem, settings: WorkflowSettings,
  signal?: AbortSignal, journal?: PendingSwitchJournal,
): Promise<ComputeGateResult> {
  const stopped = () => deny('工作流已停用，未提交本次训练');
  if (signal?.aborted) return stopped();
  const expected = accountId(item.payload.expectedAccountId);
  if (item.payload.expectedAccountId !== undefined && !expected) return deny('核准算力账号无效，禁止发车');
  const fetchOverview = async () => inspectOverview(await provider.getOverview({ bypassCache: true }), notifier);
  let available: Awaited<ReturnType<typeof fetchOverview>>;
  try { available = await fetchOverview(); }
  catch (error) {
    return deny('算力池状态探测失败，禁止盲目发车（' + notifier.redactSensitiveText(error instanceof Error ? error.message : String(error)) + '）');
  }
  if (signal?.aborted) return stopped();
  if ('blockReason' in available) return deny(available.blockReason);
  if (provider.supportsAccountBoundAcquire !== true) return deny('当前算力插件无法绑定核准账号，禁止发车');

  const current = accountId(available.active.id);
  const unresolved = (overview: ComputeOverview, ...owners: string[]) => {
    try {
      return [...(overview.pendingAllocations ?? []), ...(provider.listPendingAllocations?.() ?? [])].some(
        entry => !entry.accountId || owners.includes(entry.accountId));
    } catch { return true; }
  };
  if (available.overview.sessionsFresh === false) return deny('会话状态未核实，暂缓派发');
  if (unresolved(available.overview, current)) return deny('当前账号有待核实的算力分配，暂停派发');
  const remember=(value?:PendingSwitch)=>{
    if(journal)journal.set(provider.id,value);
    else if(value)pendingSwitch.set(provider,value);
    else pendingSwitch.delete(provider);
  };
  if (expected && current !== expected) return deny('当前活跃账号与原核准账号不一致，禁止发车');
  let pending:PendingSwitch|undefined;
  try{pending=journal?journal.get(provider.id):pendingSwitch.get(provider);}
  catch{return deny('账号切换记录无法核验，请核对算力账号');}
  if(pending){
    if(available.overview.sessionsFresh!==true||(current!==pending.target&&current!==pending.from)){
      return deny('上次自动切号尚未核实，请在算力池确认账号后重试');
    }
    try{remember();}catch{return deny('无法确认账号切换记录已保存');}
    if(current===pending.from)return deny('已核实上次切换未生效，账户状态将重新检查');
  }
  if(available.active.authInvalid)return deny('当前算力账号需要重新授权');
  const tier = VALID_GPU_TIERS.find(t => t === item.payload.hardware);
  const cooling = (account: ComputeAccount) => (account.cooldownUntilMs ?? 0) > Date.now() ||
    Boolean(tier && !accountId(item.payload.reuseSession) && (account.cooldownByTier?.[tier] ?? 0) > Date.now());
  if (cooling(available.active)) return deny('当前算力账号或所选档位处于冷却期，稍后重试');
  const estimate = item.estimatedCu ?? 0;
  if (!Number.isFinite(estimate) || estimate < 0) return deny('任务预计 CU 无法核实');
  const requestedFloor = item.payload.minBalanceCu ?? 0;
  if (typeof requestedFloor !== 'number' || !Number.isFinite(requestedFloor) || requestedFloor < 0 ||
      !Number.isFinite(settings.minBalanceCu) || settings.minBalanceCu < 0) return deny('任务余额下限无效，暂缓派发');
  const floor = Math.max(settings.minBalanceCu, requestedFloor);
  const enough = (balance: number) => balance > floor && balance >= floor + estimate;
  if (available.active.balanceCu > floor) {
    return enough(available.active.balanceCu) ? { ok: true, accountId: current } : low('扣除保留额度后，当前账号余额低于任务预计消耗');
  }
  if (expected || !item.autoSwitchAccountOnLowCu || typeof provider.switchAccount !== 'function') {
    return low(available.active.balanceCu===0?'当前账号余额为零':'当前账号余额低于设置的下限');
  }

  if(available.overview.sessionsFresh!==true)return deny('会话状态未核实，暂缓自动切号');
  const { sessions, forwards } = available.overview;
  if (!Array.isArray(sessions) || !Array.isArray(forwards)) return low('余额低于下限，会话或端口转发状态未知，禁止自动切号');
  if (forwards.length) return low('余额低于下限，有现存的端口转发，禁止自动切号');
  const protectedGpu = /(?:^|[^a-z0-9])(?:g4|rtx[\s_-]*pro[\s_-]*6000)(?:$|[^a-z0-9])/i;
  if (sessions.some((session) => session.status !== 'stopped' && (protectedGpu.test(session.hardware) || protectedGpu.test(session.gpuName ?? '')))) {
    return low('余额低于下限，有受保护的 G4 会话，禁止自动切号');
  }

  if(sessions.some(s=>s.status!=='stopped'&&s.lockOwner))return low('余额低于下限，会话被其他任务占用，禁止自动切号');
  if(sessions.some(s=>s.status!=='stopped'&&s.reused))return low('当前账号余额过低，复用会话仍在运行');
  if(sessions.some(s=>s.status!=='stopped'))return low('现有会话仍在运行或状态未明，禁止自动切号');
  let capacityBlocked = false;
  const target = available.accounts.filter((account) => {
    const id = accountId(account.id);
    if (!id || id === current || account.authInvalid || !usableBalance(account) ||
        !enough(account.balanceCu) || unresolved(available.overview,id)) return false;
    if (cooling(account)) { capacityBlocked = true; return false; }
    return true;
  }).sort((a, b) => (a.assignmentsCount??0)-(b.assignmentsCount??0)||(b.balanceCu??0)-(a.balanceCu??0))[0];
  if (!target && capacityBlocked) return deny('可用账号的所选档位仍在冷却期，稍后重试');
  if (!target) return low('算力池可用账号余额均低于安全阈值，禁止发车');
  const targetId = accountId(target.id);
  try {
    remember({from:current,target:targetId});
    const switched = await provider.switchAccount(targetId);
    if (signal?.aborted) return stopped();
    if (!switched.ok) {
      return low('低余额自动切号失败 · ' + notifier.redactSensitiveText(switched.message));
    }
    const confirmed = await fetchOverview();
    if (signal?.aborted) return stopped();
    if ('blockReason' in confirmed || accountId(confirmed.active.id) !== targetId || confirmed.active.authInvalid ||
        cooling(confirmed.active) || !enough(confirmed.active.balanceCu) ||
        confirmed.overview.sessionsFresh !== true || unresolved(confirmed.overview, current, targetId)) {
      return deny('自动切号结果未核实，已暂停派发');
    }
    remember();
    return { ok: true, accountId: targetId };
  } catch (error) {
    return deny('低余额自动切号结果未核实：' + notifier.redactSensitiveText(error instanceof Error ? error.message : String(error)));
  }
}
