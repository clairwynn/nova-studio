import type { ComputeOverview, ComputeProvider, PluginContext, RunRecord, TrainingWorkloadPort } from '@nova/plugin-sdk';
import { listAvailableDatasets, validateDatasetAvailability } from './queueSchema.js';
import type { WorkflowQueueStore } from './queueStore.js';
import type {
  WorkflowCapabilitiesStatus,
  WorkflowJobExecutor,
  WorkflowNotifierPort,
  WorkflowQueueItem,
  WorkflowSettings,
} from './types.js';

export {
  extractCheckpointFromRun,
  extractFinalLoss,
  extractSamplePreview,
  listAvailableDatasets,
  resolveRunSpentCu,
  validateDatasetAvailability,
} from './queueSchema.js';

export interface ComputeGateResult {
  ok: boolean;
  accountId?: string;
  blockReason?: string;
}

export function findBudgetExceededReason(
  store: WorkflowQueueStore,
  batchId: string | null,
  settings: WorkflowSettings,
): string | null {
  if (!Number.isFinite(settings.maxTotalCuBudget) || settings.maxTotalCuBudget < 0) {
    return '累计 CU 预算配置不明，禁止盲目发车';
  }
  const state = store.getState();
  if (state.totalSpentCu >= settings.maxTotalCuBudget) {
    return `已达累计 CU 预算上限（${state.totalSpentCu.toFixed(1)} / ${settings.maxTotalCuBudget} CU），已自动暂停剩余队列`;
  }
  if (batchId) {
    const batch = store.getBatch(batchId);
    if (batch && batch.maxTotalCuBudget !== null && batch.maxTotalCuBudget >= 0) {
      const spent = store.getBatchSpentCu(batchId);
      if (spent >= batch.maxTotalCuBudget) {
        return `批次「${batch.name}」已达 CU 预算上限（${spent.toFixed(1)} / ${batch.maxTotalCuBudget} CU），已自动暂停剩余队列`;
      }
    }
  }
  return null;
}

async function inspectProviderOverview(
  provider: ComputeProvider,
  notifier: WorkflowNotifierPort,
  item: WorkflowQueueItem,
  settings: WorkflowSettings,
): Promise<ComputeGateResult> {
  let ov: ComputeOverview;
  try {
    ov = await provider.getOverview({ bypassCache: true });
  } catch (err) {
    const msg = notifier.redactSensitiveText(err instanceof Error ? err.message : String(err));
    return { ok: false, blockReason: `算力池状态探测失败，禁止盲目发车（${msg}）` };
  }
  if (!ov || typeof ov !== 'object' || !ov.connected || ov.error) {
    const detail = ov?.error?.message ? notifier.redactSensitiveText(ov.error.message) : '未连接';
    return { ok: false, blockReason: `算力池状态不明，禁止盲目发车（${detail}）` };
  }
  if (ov.canMutate !== true) {
    return { ok: false, blockReason: '算力池当前不可写或无操作权限，禁止发车' };
  }

  const accounts = Array.isArray(ov.accounts) ? ov.accounts : [];
  const activeAccountId = typeof ov.activeAccountId === 'string' ? ov.activeAccountId.trim() : '';
  if (!activeAccountId) {
    return { ok: false, blockReason: '算力池当前活跃账号身份不明，禁止盲目发车' };
  }
  const activeAcc = accounts.find((a) => a.id === activeAccountId);
  if (!activeAcc) {
    return { ok: false, blockReason: '当前活跃算力账号状态不明，禁止盲目发车' };
  }

  const totalExplicitInvalid =
    ov.totalBalanceCu === null ||
    (ov.totalBalanceCu !== undefined && (!Number.isFinite(ov.totalBalanceCu) || ov.totalBalanceCu < 0));
  const activeBalanceInvalid =
    activeAcc.balanceCu == null ||
    !Number.isFinite(activeAcc.balanceCu) ||
    activeAcc.balanceCu < 0 ||
    activeAcc.usageStale === true;
  if (totalExplicitInvalid || activeBalanceInvalid) {
    return { ok: false, blockReason: '算力账号余额未知或状态不明，禁止盲目发车' };
  }

  const activeBalance = activeAcc.balanceCu!;
  if (settings.minBalanceCu > 0 && activeBalance < settings.minBalanceCu) {
    if (item.autoSwitchAccountOnLowCu && typeof provider.switchAccount === 'function') {
      const candidates = accounts
        .filter((a) => typeof a.id === 'string' && a.id.trim().length > 0 && a.id !== activeAcc.id && typeof a.balanceCu === 'number' && Number.isFinite(a.balanceCu) && a.usageStale !== true && a.balanceCu >= settings.minBalanceCu)
        .sort((a, b) => (b.balanceCu ?? 0) - (a.balanceCu ?? 0));
      const target = candidates[0];
      if (!target) return { ok: false, blockReason: `算力池可用账号余额均低于 ${settings.minBalanceCu} CU，禁止发车` };
      try {
        const switched = await provider.switchAccount(target.id);
        if (!switched.ok) return { ok: false, blockReason: `低余额自动切号失败：${notifier.redactSensitiveText(switched.message)}` };
      } catch (err) {
        const msg = notifier.redactSensitiveText(err instanceof Error ? err.message : String(err));
        return { ok: false, blockReason: `低余额自动切号失败：${msg}` };
      }
      return { ok: true, accountId: target.id.trim() };
    }
    return { ok: false, blockReason: `当前账号余额（${activeBalance.toFixed(1)} CU）低于安全阈值 ${settings.minBalanceCu} CU，禁止发车` };
  }
  return { ok: true, accountId: activeAcc.id.trim() };
}

export async function evaluateComputeGate(
  ctx: PluginContext,
  notifier: WorkflowNotifierPort,
  item: WorkflowQueueItem,
  settings: WorkflowSettings,
): Promise<ComputeGateResult> {
  const providerId = typeof item.payload.providerId === 'string' && item.payload.providerId.trim()
    ? item.payload.providerId.trim()
    : undefined;
  const provider = ctx.registry.getComputeProvider(providerId);
  if (!provider) {
    return {
      ok: false,
      blockReason: providerId ? `未找到指定的算力提供器：${providerId}` : '未启用算力池插件，禁止盲目发车',
    };
  }
  return inspectProviderOverview(provider, notifier, item, settings);
}

export type DispatchLookupResult =
  | { state: 'found'; run: RunRecord }
  | { state: 'absent' }
  | { state: 'unknown' };

export async function findRunByDispatchKey(
  ctx: PluginContext,
  executor: WorkflowJobExecutor,
  dispatchKey: string,
): Promise<DispatchLookupResult> {
  if (!dispatchKey) return { state: 'unknown' };
  let checked = false;
  let errored = false;
  if (typeof executor.findRunByIdempotencyKey === 'function') {
    try {
      const found = await executor.findRunByIdempotencyKey(dispatchKey);
      if (found) return { state: 'found', run: found };
      checked = true;
    } catch { errored = true; }
  }
  if (typeof ctx.runs.listRuns === 'function') {
    try {
      const hit = ctx.runs.listRuns({ kind: 'train', limit: 200 }).find((r) => r.config?._idempotencyKey === dispatchKey)
        ?? ctx.runs.listRuns({ limit: 200 }).find((r) => r.config?._idempotencyKey === dispatchKey);
      if (hit) return { state: 'found', run: hit };
      checked = true;
    } catch { errored = true; }
  }
  return !errored && checked ? { state: 'absent' } : { state: 'unknown' };
}

export function readWorkflowCapabilities(
  ctx: PluginContext,
  isTrainingWorkloadActive?: () => boolean | null,
): WorkflowCapabilitiesStatus {
  const computeProviders = ctx.registry.listComputeProviders();
  const trainingEngines = ctx.registry.listTrainingEngines();
  const workloads = ctx.registry.listTrainingWorkloads?.() ?? [];
  const hasWorkload = workloads.length > 0 || Boolean(ctx.registry.getTrainingWorkload?.());
  const workloadState = isTrainingWorkloadActive?.() ?? null;
  const trainingAvailable = trainingEngines.length > 0 && hasWorkload && workloadState !== false;
  return {
    computeAvailable: computeProviders.length > 0,
    computeProviderIds: computeProviders.map((p) => p.id),
    computeNote: computeProviders.length > 0 ? null : '未启用算力池插件',
    trainingAvailable,
    trainingEngineIds: trainingEngines.map((e) => e.id),
    trainingNote: trainingAvailable ? null : (!hasWorkload || workloadState === false ? '等待炼丹插件启用' : '未检测到可用训练引擎'),
  };
}

export function createDefaultExecutor(
  ctx: PluginContext,
  isTrainingWorkloadActive: () => boolean | null,
): WorkflowJobExecutor {
  const resolveEngine = (item: WorkflowQueueItem) => {
    const reqEngine = typeof item.payload.engineId === 'string' ? item.payload.engineId.trim() : '';
    return reqEngine ? ctx.registry.getTrainingEngine(reqEngine) : ctx.registry.listTrainingEngines()[0] ?? null;
  };
  const resolveWorkload = (item?: WorkflowQueueItem): TrainingWorkloadPort | null => {
    const reqId = item && typeof item.payload.workloadId === 'string' ? item.payload.workloadId.trim() : '';
    return ctx.registry.getTrainingWorkload?.(reqId || undefined) ?? null;
  };
  const listWorkloads = (): TrainingWorkloadPort[] => {
    const out: TrainingWorkloadPort[] = [];
    const primary = ctx.registry.getTrainingWorkload?.();
    if (primary) out.push(primary);
    for (const w of ctx.registry.listTrainingWorkloads?.() ?? []) {
      if (!out.includes(w)) out.push(w);
    }
    return out;
  };

  return {
    checkTrainingReady: async (item) => {
      if (isTrainingWorkloadActive() === false) return { available: false, reason: '等待炼丹插件启用' };
      if (!resolveWorkload(item)) return { available: false, reason: '等待炼丹插件启用（未注册训练工作负载服务）' };
      if (!resolveEngine(item)) return { available: false, reason: '等待炼丹插件启用（未检测到可用训练引擎）' };
      return validateDatasetAvailability(ctx, item.payload);
    },
    verifyRelayCheckpoint: (item, checkpoint) => resolveWorkload(item)?.verifyRelayCheckpoint?.(checkpoint),
    dispatchJob: async ({ item, attempt, idempotencyKey, resumeCheckpointPath, accountId }) => {
      const workload = resolveWorkload(item);
      if (!workload) return { accepted: false, runId: '', error: '等待炼丹插件启用（未注册训练工作负载服务）' };
      const engine = resolveEngine(item);
      if (!engine) return { accepted: false, runId: '', error: '等待炼丹插件启用（未检测到可用训练引擎）' };
      const dsCheck = await validateDatasetAvailability(ctx, item.payload);
      if (!dsCheck.available) return { accepted: false, runId: '', error: dsCheck.reason || '未选择有效数据集，请先选择可用数据集' };
      const reqProvider = typeof item.payload.providerId === 'string' && item.payload.providerId.trim()
        ? item.payload.providerId.trim()
        : undefined;
      const provider = ctx.registry.getComputeProvider(reqProvider);
      if (!provider) return { accepted: false, runId: '', error: '未启用算力池插件，禁止盲目发车' };
      const approvedAccountId = typeof accountId === 'string' ? accountId.trim() : '';
      if (!approvedAccountId) return { accepted: false, runId: '', error: '缺少已核准的算力账号标识，禁止启动训练' };

      const existingProfile =
        typeof item.payload.profileId === 'string' && item.payload.profileId.trim()
          ? item.payload.profileId.trim()
          : typeof item.payload.recipeId === 'string' && item.payload.recipeId.trim()
            ? item.payload.recipeId.trim()
            : '';
      let resolvedProfileId = existingProfile;
      if (!resolvedProfileId) {
        try {
          const profiles = typeof engine.listModelProfiles === 'function' ? await engine.listModelProfiles() : [];
          const firstProfile = profiles?.[0]?.id;
          if (typeof firstProfile === 'string' && firstProfile.trim()) {
            resolvedProfileId = firstProfile.trim();
          } else if (typeof engine.listRecipes === 'function') {
            const recipes = await engine.listRecipes();
            const firstRecipe = recipes?.[0]?.id;
            if (typeof firstRecipe === 'string' && firstRecipe.trim()) {
              resolvedProfileId = firstRecipe.trim();
            }
          }
        } catch {
          /* let trainer-studio report the explicit missing profile error */
        }
      }

      const payload: Record<string, unknown> = {
        ...item.payload,
        jobName: typeof item.payload.jobName === 'string' && item.payload.jobName.trim() ? item.payload.jobName.trim() : item.title,
        engineId: engine.id,
        ...(resolvedProfileId ? { profileId: resolvedProfileId, recipeId: resolvedProfileId } : {}),
        datasetId: String(item.payload.datasetId).trim(),
        providerId: provider.id,
        hardware: typeof item.payload.hardware === 'string' && item.payload.hardware.trim() ? item.payload.hardware.trim() : 'L4',
        queueId: item.id,
        attempt,
        ...(resumeCheckpointPath ? { resumeCheckpointPath } : {}),
        accountId: approvedAccountId,
        expectedAccountId: approvedAccountId,
      };
      const res = await workload.startTraining(payload, {
        idempotencyKey, expectedAccountId: approvedAccountId, ...(item.relayCheckpoint ? { relayCheckpoint: item.relayCheckpoint } : {}),
      });
      if (res && res.accepted === false) {
        return { accepted: false, runId: '', error: res.error || '训练服务未受理该任务' };
      }
      if (!res || res.accepted !== true || typeof res.runId !== 'string' || !res.runId.trim()) {
        throw new Error(res?.error || '训练服务返回无效受理回执');
      }
      return { accepted: true, runId: res.runId, deduplicated: res.deduplicated };
    },
    cancelJob: async (runId, opts) => {
      const workloads = listWorkloads();
      if (workloads.length === 0) return { accepted: false, error: '未注册训练工作负载服务' };
      let lastErr = '未找到活跃中的该训练任务';
      for (const w of workloads) {
        const res = await w.cancelTraining(runId, opts);
        if (res.accepted) return res;
        if (res.error) lastErr = res.error;
      }
      return { accepted: false, error: lastErr };
    },
    findRunByIdempotencyKey: async (key) => {
      for (const w of listWorkloads()) {
        const found = await w.findRunByIdempotencyKey(key);
        if (found) return found;
      }
      return null;
    },
  };
}
