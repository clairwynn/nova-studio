import { pendingSwitchJournal } from './pendingSwitch.js';
import type { PluginContext, RunRecord, TrainingWorkloadPort } from '@stelaxis/plugin-sdk';
import { inspectProviderOverview, type ComputeGateResult } from './computeAccountGate.js';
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

export type { ComputeGateResult } from './computeAccountGate.js';

export function exceedsCuBudget(total: number, limit: number): boolean {
  if (!Number.isFinite(total) || !Number.isFinite(limit)) return true;
  return total - limit > Math.max(Math.abs(total), Math.abs(limit)) * Number.EPSILON;
}

export function findBudgetExceededReason(
  store: WorkflowQueueStore,
  batchId: string | null,
  settings: WorkflowSettings,
  proposedCu = 0,
): string | null {
  if (!Number.isFinite(settings.maxTotalCuBudget) || settings.maxTotalCuBudget < 0) {
    return '累计 CU 预算配置不明，禁止盲目发车';
  }
  if (!Number.isFinite(proposedCu) || proposedCu < 0) return '任务预计 CU 无法核实，禁止发车';
  const state = store.getState();
  const used=state.totalSpentCu+store.heldCu();
  if (used >= settings.maxTotalCuBudget) {
    return `已达累计 CU 预算上限（${used.toFixed(1)} / ${settings.maxTotalCuBudget} CU），已自动暂停剩余队列`;
  }
  if (exceedsCuBudget(used + proposedCu, settings.maxTotalCuBudget)) {
    return '任务预计超出队列剩余预算，已暂停发车';
  }
  if (batchId) {
    const batch = store.getBatch(batchId);
    if (batch && batch.maxTotalCuBudget !== null && batch.maxTotalCuBudget >= 0) {
      const spent = store.getBatchSpentCu(batchId)+store.heldCu(batchId);
      if (spent >= batch.maxTotalCuBudget) {
        return `批次「${batch.name}」已达 CU 预算上限（${spent.toFixed(1)} / ${batch.maxTotalCuBudget} CU），已自动暂停剩余队列`;
      }
      if (exceedsCuBudget(spent + proposedCu, batch.maxTotalCuBudget)) {
        return '任务预计超出批次「' + batch.name + '」剩余预算，已暂停发车';
      }
    }
  }
  return null;
}

export async function evaluateComputeGate(
  ctx: PluginContext,
  notifier: WorkflowNotifierPort,
  item: WorkflowQueueItem,
  settings: WorkflowSettings,
  signal?: AbortSignal,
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
  return inspectProviderOverview(provider, notifier, item, settings, signal, pendingSwitchJournal(ctx.dataDir));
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
    trainingNote: trainingAvailable ? null : (!hasWorkload || workloadState === false ? '等待训练插件启用' : '未检测到可用训练引擎'),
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
      if (isTrainingWorkloadActive() === false) return { available: false, reason: '等待训练插件启用' };
      if (!resolveWorkload(item)) return { available: false, reason: '等待训练插件启用（未注册训练工作负载服务）' };
      if (!resolveEngine(item)) return { available: false, reason: '等待训练插件启用（未检测到可用训练引擎）' };
      return validateDatasetAvailability(ctx, item.payload);
    },
    verifyRelayCheckpoint: (item, checkpoint) => resolveWorkload(item)?.verifyRelayCheckpoint?.(checkpoint),
    dispatchJob: async ({ item, attempt, idempotencyKey, resumeCheckpointPath, accountId, signal }) => {
      const stopped = { accepted: false, runId: '', error: '工作流已停用，未提交本次训练' };
      if (signal?.aborted) return stopped;
      const workload = resolveWorkload(item);
      if (!workload) return { accepted: false, runId: '', error: '等待训练插件启用（未注册训练工作负载服务）' };
      const engine = resolveEngine(item);
      if (!engine) return { accepted: false, runId: '', error: '等待训练插件启用（未检测到可用训练引擎）' };
      const dsCheck = await validateDatasetAvailability(ctx, item.payload);
      if (signal?.aborted) return stopped;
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
          if (signal?.aborted) return stopped;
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
      if (signal?.aborted) return stopped;
      if (isTrainingWorkloadActive() === false || resolveWorkload(item) !== workload) {
        return { accepted: false, runId: '', error: '训练工作负载已变动，请重新核查' };
      }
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
    controlJob:async(runId,op)=>{
      const run=ctx.runs.getRun(runId);
      const workload=run&&ctx.registry.getTrainingWorkload?.(run.pluginId);
      if(!workload||run.legacyReadOnly)return {accepted:false,error:'原训练服务不可用'};
      const result=op==='pause'?await workload.pauseTraining?.(runId):await workload.resumeTraining?.(runId);
      return result??{accepted:false,error:'训练服务不支持此控制操作'};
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
