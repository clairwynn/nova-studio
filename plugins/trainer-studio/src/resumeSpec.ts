import path from 'node:path';
import {
  AutoRelayCheckpointSchema, isActiveRunStatus, type AutoRelayCheckpoint, type PluginContext,
  type RelayCheckpointValidation, type RunRecord, type TrainJobSpec, type WorkflowAutomationPort,
} from '@stelaxis/plugin-sdk';
import { classifyArtifactPath, INTERNAL_RESUME_FINGERPRINT_KEY } from './artifactPolicy.js';
import { verifyCheckpointFileSync } from './checkpointDiskSync.js';
import { isSafeCkptName, verifySyncedCheckpointFile, type SyncedCheckpointRecord } from './checkpointSync.js';
import { redactSecretText } from './preflightAuth.js';
import { INTERNAL_SMOKE_PROBE_ID_KEY } from './preflightTypes.js';
import { buildWizardPatchFromRunConfig } from './runHistory.js';

export type { SyncedCheckpointRecord };
export const MAX_AUTO_RELAYS = 3;
export type RunFailureKind = 'disconnect' | 'oom' | 'cancelled' | 'delivery_failed' | 'other';
export interface RunFailureClassifyInput { cancelled?: boolean; oomDetected?: boolean; deliveryFailed?: boolean; disconnected?: boolean; exitCode?: number | null; error?: unknown; message?: string; consecutivePollErrs?: number; maxPollErrs?: number; runStatus?: RunRecord['status'] | string; }
export interface VerifiedCheckpointDiskCheck { ok: boolean; record?: SyncedCheckpointRecord; reason?: string; }
export interface DisconnectRecoveryOptions { ctx: Pick<PluginContext, 'runs' | 'registry'>; run: RunRecord; failureKind: RunFailureKind; lastSyncedCheckpoint?: SyncedCheckpointRecord | null; workflowPort?: WorkflowAutomationPort | null; autoRelayOnDisconnect?: boolean; relayCount?: number; maxAutoRelays?: number; nextRunId?: string; persistMetrics?: boolean; }
export interface DisconnectRecoveryResult { triggered: boolean; deduplicated: boolean; mode: 'queue_managed' | 'standalone_enqueued' | 'manual_only' | 'skipped'; recoveryKey?: string; queueId?: string; resumeSpec?: TrainJobSpec; reason?: string; }
type RecoveryMetricsPatch = RunRecord['metrics'] & { failureKind?: RunFailureKind; relayEligible?: boolean; oomDetected?: boolean; lastSyncedCheckpoint?: SyncedCheckpointRecord; latestCheckpointPath?: string; latestCheckpoint?: string; recoveryTriggeredKey?: string; recoveryQueueId?: string; };
interface RecoveryLockScope { inFlight: Map<string, Promise<DisconnectRecoveryResult>>; completed: Map<string, DisconnectRecoveryResult>; }

const [SHA256_HEX_RE, RELAY_TITLE_SUFFIX_RE, EXTRA_SECRET_SCRUB_RE, COOKIE_SCRUB_RE, SAFE_ML_KEY_RE] = [
  /^[0-9a-f]{64}$/i, /（断卡续训 #\d+）$/, /(?<![A-Za-z0-9_])whsec_[A-Za-z0-9_-]{4,}/g, /(\b(?:Set-)?Cookie['"]?\s*[:=]\s*['"]?)[^\s,;'"`}\]]+/gi,
  /(?:tokenizer|token_?length|keep_?tokens?|token_?count|num_?tokens?|max_?tokens?|token_?dim)/i,
];
const CANCEL_TEXT_RE = /任务已取消|用户取消|人工取消|已人工停止|cancelled\s+by\s+user|user[_\s-]*cancell?ed/i;
const OOM_TEXT_RE = /\boom\b|out\s+of\s+memory|cuda\s+out\s+of\s+memory|cuda\s+error.*memory|cublas_status_alloc_failed|oom\s+killer|sigkill|显存溢出|显存不足|内存溢出/i;
const DELIVERY_TEXT_RE = /delivery[_\s-]*fail|archive[_\s-]*fail|manifest.*fail|flush_and_unmount|low_disk_space|归档.*失败|交付.*失败|产物.*回传失败|产物.*校验失败|产物核验未通过/i;
const DISCONNECT_TEXT_RE = /(?:会话|运行时|云卡|云端训练环境)(?:已|意外|被)?(?:断开|不存在|丢失|失联|重置|过期|终止)|掉卡|\b(?:session|runtime)(?:[_\s-]+(?:has|was|been|is|already))*[_\s-]+(?:disconnect(?:ed)?|lost|closed|gone|expired|terminated|reset)\b/i;
const SECRET_KEY_RE = /(?:token|secret|password|passwd|apikey|api[_-]key|access[_-]key|private[_-]key|authorization|auth[_-]?header|proxy[_-]?auth|cookie|credential|bearer|webhook)|(?:^|[_-])(?:pwd|auth)(?:$|[_-])/i;
const SECRET_TEXT_RE = /(?<![A-Za-z0-9_])(?:hf_|civitai_|ms_|ghp_|github_pat_|sk-|AIza|ya29\.|AKIA|whsec_)|\b(?:Bearer|Basic)\s+[^\s]+|\b(?:Authorization|Set-Cookie|Cookie)\s*[:=]|[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@|[?&](?:token|api_?key|access_token|secret|auth|key|sig|signature|policy|awsaccesskeyid|googleaccessid|x-(?:amz|goog)-(?:signature|credential|security-token))=|\b(?:hf_?token|civitai_?token|modelscope_?token|api_?key|access_?token|webhook_?secret)\s*[:=]/i;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const INTERNAL_KEYS: ReadonlySet<string> = new Set([
  INTERNAL_RESUME_FINGERPRINT_KEY, 'resumeInputFingerprint', INTERNAL_SMOKE_PROBE_ID_KEY, '_idempotencyKey', 'qtype',
  'resolvedAssetPaths', 'queueId', 'localOutputDir', 'driveOutputDir', 'remoteRunDir', 'remoteSecretsPath',
  'recoveryTriggeredKey', 'recoveryQueueId', 'expectedAccountId', 'accountId', 'attempt', 'reuseSession',
]);
const TOP_LEVEL_START_KEYS: ReadonlySet<string> = new Set([
  'resumeCheckpointPath', 'disableSampling', 'cacheTextEmbeddings', 'gradientCheckpointing',
  'quantize', 'quantizeMode', 'seed', 'dtype', 'optimizer', 'scheduler', 'modelNameOrPath', 'sampleEvery', 'samplePrompts',
]);
const SPEC_EXTRA_KEYS = ['optimizer', 'scheduler', 'dtype', 'quantize', 'quantizeMode', 'gradientCheckpointing', 'sampleEvery', 'useCloudCache', 'preferMirror'] as const;
const PAYLOAD_PATCH_KEYS = [
  'datasetProviderId', 'highMem', 'retryIntervalSec', 'maxAttempts', 'useDrive', 'driveSubdir', 'useCloudCache', 'preferMirror',
  'steps', 'learningRate', 'loraRank', 'resolution', 'batchSize', 'gradAccum', 'saveEvery', 'optimizer', 'scheduler', 'dtype',
  'quantizeMode', 'quantize', 'cacheTextEmbeddings', 'gradientCheckpointing', 'disableSampling', 'sampleEvery',
] as const;

const recoveryScopes = new WeakMap<object, RecoveryLockScope>();
const isPlainRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const asRecord = (v: unknown): Record<string, unknown> => (isPlainRecord(v) ? v : {});
const pickStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const extractErrorText = (err: unknown): string => (err instanceof Error ? err.message : typeof err === 'string' ? err : isPlainRecord(err) && typeof err.message === 'string' ? err.message : '');
const scrubString = (text: string): string => (SECRET_TEXT_RE.test(text) ? redactSecretText(text).replace(COOKIE_SCRUB_RE, '$1[REDACTED]').replace(EXTRA_SECRET_SCRUB_RE, '[REDACTED]') : text);
const persistMetrics = (ctx: Pick<PluginContext, 'runs'>, runId: string, patch: RecoveryMetricsPatch, enabled: boolean): void => { if (enabled && typeof ctx.runs.updateRun === 'function') ctx.runs.updateRun(runId, { metrics: patch }); };
const makeDeduped = (mode: DisconnectRecoveryResult['mode'], recoveryKey: string, resumeSpec: TrainJobSpec, queueId?: string): DisconnectRecoveryResult => ({ triggered: false, deduplicated: true, mode, recoveryKey, ...(queueId ? { queueId } : {}), resumeSpec, reason: '重复恢复触发已去重' });
const getRecoveryScope = (runsPort: object): RecoveryLockScope => {
  let scope = recoveryScopes.get(runsPort);
  if (!scope) { scope = { inFlight: new Map(), completed: new Map() }; recoveryScopes.set(runsPort, scope); }
  return scope;
};

function sanitizeValueDeep(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') return scrubString(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeValueDeep(item, depth + 1)).filter((item) => item !== undefined);
  if (!isPlainRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key) || INTERNAL_KEYS.has(key) || (!SAFE_ML_KEY_RE.test(key) && SECRET_KEY_RE.test(key))) continue;
    const cleaned = sanitizeValueDeep(value[key], depth + 1);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}

function prepareResumeBase(run: RunRecord, verified: SyncedCheckpointRecord | VerifiedCheckpointDiskCheck) {
  const rec = 'ok' in verified ? (verified.ok ? verified.record : undefined) : verified;
  if (!rec || rec.verified !== true || !pickStr(rec.localPath)) throw new Error('缺少已通过磁盘核验的 lastSyncedCheckpoint，拒绝构造续训规格');
  const ckpt: SyncedCheckpointRecord = { ...rec, localPath: path.resolve(rec.localPath.trim()), sha256: rec.sha256.trim().toLowerCase() };
  const cfg = isPlainRecord(run.config) ? run.config : {};
  const patch = buildWizardPatchFromRunConfig(run, { mode: 'resume', resumeCheckpointPath: ckpt.localPath });
  return { ckpt, cfg, patch, extra: (sanitizeValueDeep(patch.extraConfig) as Record<string, unknown> | undefined) ?? {} };
}

export function classifyRunFailure(input: RunFailureClassifyInput): RunFailureKind {
  if (input.cancelled === true || input.runStatus === 'stopped' || input.runStatus === 'cancelled') return 'cancelled';
  if (input.oomDetected === true) return 'oom';
  if (input.deliveryFailed === true) return 'delivery_failed';
  const text = `${input.message ?? ''} ${extractErrorText(input.error)}`.trim();
  if (text && CANCEL_TEXT_RE.test(text)) return 'cancelled';
  if (input.exitCode === 137 || (text && OOM_TEXT_RE.test(text))) return 'oom';
  if (text && DELIVERY_TEXT_RE.test(text)) return 'delivery_failed';
  if (typeof input.exitCode === 'number' && input.exitCode !== 0) return 'other';
  if (input.disconnected === true || (text && DISCONNECT_TEXT_RE.test(text))) return 'disconnect';
  return 'other';
}

function parseVerifiedCandidate(record: unknown): { ok: true; candidate: SyncedCheckpointRecord } | { ok: false; reason: string } {
  if (!isPlainRecord(record)) return { ok: false, reason: '缺失已同步的检查点记录' };
  if (record.verified !== true) return { ok: false, reason: '检查点尚未通过同步校验（verified !== true）' };
  const [step, bytes, syncedAt] = [record.step, record.bytes, record.syncedAt];
  const [remotePath, localPathRaw, fileName, shaRaw] = [pickStr(record.remotePath), pickStr(record.localPath), pickStr(record.fileName), pickStr(record.sha256)];
  if (typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0 || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0 || typeof syncedAt !== 'number' || !Number.isFinite(syncedAt) || syncedAt < 0 || !remotePath || !localPathRaw || !fileName || !isSafeCkptName(fileName) || !shaRaw || !SHA256_HEX_RE.test(shaRaw)) {
    return { ok: false, reason: '检查点元数据不完整或文件名非法' };
  }
  const resolvedPath = path.resolve(localPathRaw);
  const pathCls = classifyArtifactPath(resolvedPath, { isAbsoluteInput: true });
  if (!pathCls.ok) return { ok: false, reason: `检查点路径非法或为临时文件：${pathCls.reason || pathCls.kind}` };
  const nameCls = classifyArtifactPath(fileName);
  if (!nameCls.ok) return { ok: false, reason: `检查点文件名非合法模型权重：${nameCls.reason || nameCls.kind}` };
  const runId = pickStr(record.runId), remoteSig = pickStr(record.remoteSignature);
  return { ok: true, candidate: {
    step, remotePath, localPath: resolvedPath, fileName, sha256: shaRaw.toLowerCase(), bytes, syncedAt, verified: true,
    ...(runId ? { runId } : {}), ...(remoteSig ? { remoteSignature: remoteSig } : {}),
  } };
}

export function verifyLastSyncedCheckpointOnDisk(record: unknown): VerifiedCheckpointDiskCheck {
  const parsed = parseVerifiedCandidate(record);
  if (!parsed.ok) return parsed;
  return verifyCheckpointFileSync(parsed.candidate);
}

export async function verifyLastSyncedCheckpointOnDiskAsync(record: unknown): Promise<VerifiedCheckpointDiskCheck> {
  const parsed = parseVerifiedCandidate(record);
  if (!parsed.ok) return parsed;
  const check = await verifySyncedCheckpointFile(parsed.candidate);
  return check.ok ? { ok: true, record: parsed.candidate } : { ok: false, reason: check.reason };
}
function checkApprovedRelayMeta(ctx: Pick<PluginContext, 'runs' | 'pluginId'>, raw: AutoRelayCheckpoint): { ok: true; recorded: Record<string, unknown> } | { ok: false; res: Exclude<RelayCheckpointValidation, { state: 'ready' }> } {
  const invalid = (reason: string): { ok: false; res: Exclude<RelayCheckpointValidation, { state: 'ready' }> } => ({ ok: false, res: { state: 'invalid', reason } });
  const parsed = AutoRelayCheckpointSchema.safeParse(raw);
  if (!parsed.success) return invalid('接力检查点绑定记录不完整，请手动恢复');
  const checkpoint = parsed.data, source = ctx.runs.getRun(checkpoint.runId), metrics = asRecord(source?.metrics);
  if (!source || source.kind !== 'train' || source.pluginId !== ctx.pluginId || metrics.failureKind !== 'disconnect' || metrics.relayEligible !== true || metrics.oomDetected === true) return invalid('来源训练未确认断卡或未获准自动接力，请手动恢复');
  if (isActiveRunStatus(source.status)) return { ok: false, res: { state: 'pending', reason: '等待来源训练确认断卡终态' } };
  if (source.status !== 'failed') return invalid('来源训练终态不允许自动接力');
  const recorded = asRecord(metrics.lastSyncedCheckpoint), recordedHash = pickStr(recorded.sha256)?.toLowerCase();
  if (recorded.runId !== source.id || recorded.localPath !== checkpoint.localPath || recorded.bytes !== checkpoint.bytes || recordedHash !== checkpoint.sha256) return invalid('检查点与批准时的路径、大小或摘要不一致，请手动恢复');
  return { ok: true, recorded };
}
export function verifyApprovedRelayCheckpoint(ctx: Pick<PluginContext, 'runs' | 'pluginId'>, raw: AutoRelayCheckpoint): RelayCheckpointValidation {
  const meta = checkApprovedRelayMeta(ctx, raw);
  if (!meta.ok) return meta.res;
  const disk = verifyLastSyncedCheckpointOnDisk(meta.recorded);
  return disk.ok ? { state: 'ready' } : { state: 'invalid', reason: disk.reason || '接力检查点内容无法核验' };
}
export async function checkApprovedResumeInput(ctx: Pick<PluginContext, 'runs' | 'pluginId'>, checkpoint: AutoRelayCheckpoint | undefined, resumePath: string | undefined, requiresEvidence: boolean): Promise<string | null> {
  if (!checkpoint) return requiresEvidence ? '自动接力启动缺少来源轮次的已核验检查点，请手动恢复' : null;
  const meta = checkApprovedRelayMeta(ctx, checkpoint);
  if (!meta.ok) return meta.res.reason;
  const disk = await verifyLastSyncedCheckpointOnDiskAsync(meta.recorded);
  return !disk.ok ? (disk.reason || '接力检查点内容无法核验') : resumePath === checkpoint.localPath ? null : '接力输入与批准的检查点路径不一致';
}

export function buildResumeTrainJobSpec(run: RunRecord, verified: SyncedCheckpointRecord | VerifiedCheckpointDiskCheck, opts?: { nextRunId?: string }): TrainJobSpec {
  const { ckpt, cfg, patch, extra } = prepareResumeBase(run, verified);
  for (const k of SPEC_EXTRA_KEYS) if (patch[k] !== undefined) extra[k] = patch[k];
  if (patch.samplePrompts !== undefined) extra.samplePrompts = patch.samplePrompts.map(scrubString);
  if (patch.modelNameOrPath !== undefined) extra.modelNameOrPath = scrubString(patch.modelNameOrPath);
  if (patch.seed !== null && patch.seed !== undefined) extra.seed = patch.seed; else delete extra.seed;
  delete extra.resumeCheckpointPath; delete extra.disableSampling; delete extra.cacheTextEmbeddings;
  const [nextRunId, datasetLocalPath] = [pickStr(opts?.nextRunId) ?? `${run.id}-resume-s${ckpt.step}`, pickStr(cfg.datasetLocalPath)];
  return {
    runId: nextRunId, jobName: scrubString(patch.jobName ?? pickStr(run.title) ?? run.id),
    engineId: patch.engineId ?? pickStr(run.engineId) ?? '', recipeId: patch.profileId ?? patch.recipeId ?? '',
    datasetId: patch.datasetId ?? '', datasetName: pickStr(cfg.datasetName) ?? patch.datasetId ?? '',
    ...(datasetLocalPath ? { datasetLocalPath } : {}), datasetRemotePath: `/content/runs/${nextRunId}/dataset`,
    triggerWord: patch.triggerWord !== undefined ? scrubString(patch.triggerWord) : '',
    steps: patch.steps ?? 1000, learningRate: patch.learningRate ?? 1e-4, loraRank: patch.loraRank ?? 16,
    batchSize: patch.batchSize ?? 1, gradAccum: patch.gradAccum ?? 1, saveEvery: patch.saveEvery ?? 250,
    resolution: patch.resolution ?? 1024, disableSampling: patch.disableSampling ?? false,
    cacheTextEmbeddings: patch.cacheTextEmbeddings ?? false, resumeCheckpointPath: ckpt.localPath, extraConfig: extra,
  };
}

export function buildResumeStartPayload(run: RunRecord, verified: SyncedCheckpointRecord | VerifiedCheckpointDiskCheck): Record<string, unknown> {
  const { ckpt, cfg, patch, extra } = prepareResumeBase(run, verified);
  for (const k of TOP_LEVEL_START_KEYS) delete extra[k];
  const profileId = patch.profileId ?? patch.recipeId ?? '';
  const payload: Record<string, unknown> = {
    jobName: scrubString(patch.jobName ?? pickStr(run.title) ?? run.id), engineId: patch.engineId ?? pickStr(run.engineId) ?? '',
    profileId, recipeId: profileId, datasetId: patch.datasetId ?? '', hardware: patch.hardware ?? 'L4',
    resumeCheckpointPath: ckpt.localPath, extraConfig: extra,
  };
  const providerId = patch.providerId ?? pickStr(run.providerId);
  if (providerId !== undefined) payload.providerId = providerId;
  for (const k of PAYLOAD_PATCH_KEYS) if (patch[k] !== undefined) payload[k] = patch[k];
  if (typeof cfg.minVramMib === 'number' && Number.isFinite(cfg.minVramMib) && cfg.minVramMib >= 0) payload.minVramMib = Math.round(cfg.minVramMib);
  if (typeof cfg.autoRetry === 'boolean') payload.autoRetry = cfg.autoRetry;
  if (typeof cfg.enableSmokeTest === 'boolean') payload.enableSmokeTest = cfg.enableSmokeTest;
  const autoStopOnFinish = patch.autoStopOnFinish ?? (typeof run.autoStop === 'boolean' ? run.autoStop : undefined);
  if (autoStopOnFinish !== undefined) payload.autoStopOnFinish = autoStopOnFinish;
  if (patch.triggerWord !== undefined) payload.triggerWord = scrubString(patch.triggerWord);
  if (patch.seed !== null && patch.seed !== undefined) payload.seed = patch.seed;
  if (patch.samplePrompts !== undefined) payload.samplePrompts = patch.samplePrompts.map(scrubString);
  if (patch.storageFavorite) { payload.storageFavorite = patch.storageFavorite; payload.storageFavoriteIdentity = patch.storageFavoriteIdentity; }
  else if (patch.modelNameOrPath !== undefined) payload.modelNameOrPath = scrubString(patch.modelNameOrPath);
  return payload;
}

export async function triggerDisconnectRecovery(opts: DisconnectRecoveryOptions): Promise<DisconnectRecoveryResult> {
  const persist = opts.persistMetrics !== false;
  const latestRun = (typeof opts.ctx.runs.getRun === 'function' ? opts.ctx.runs.getRun(opts.run.id) : null) ?? opts.run;
  const cfg = isPlainRecord(latestRun.config) ? latestRun.config : (isPlainRecord(opts.run.config) ? opts.run.config : {});
  const [lm, rm] = [asRecord(latestRun.metrics), asRecord(opts.run.metrics)];
  const skip = (patch: RecoveryMetricsPatch, reason: string, extra?: Partial<DisconnectRecoveryResult>): DisconnectRecoveryResult => {
    persistMetrics(opts.ctx, opts.run.id, patch, persist);
    return { triggered: false, deduplicated: false, mode: 'skipped', reason, ...extra };
  };
  if (opts.failureKind !== 'disconnect') {
    const reason = opts.failureKind === 'oom' ? 'OOM 崩溃禁止自动接力续训' : opts.failureKind === 'cancelled' ? '用户取消任务禁止自动接力续训' : `故障类型（${opts.failureKind}）不触发断卡自动接力`;
    return skip({ failureKind: opts.failureKind, relayEligible: false, ...(opts.failureKind === 'oom' ? { oomDetected: true } : {}) }, reason);
  }
  if (cfg.supportsResume === false) return skip({ failureKind: 'disconnect', relayEligible: false }, '当前模型画像不支持断点续训');
  const sourceRecord = opts.lastSyncedCheckpoint !== undefined ? opts.lastSyncedCheckpoint : lm.lastSyncedCheckpoint;
  if (asRecord(sourceRecord).runId !== latestRun.id) {
    return skip({ failureKind: 'disconnect', relayEligible: false }, '缺失本轮训练已同步的检查点，禁止触发断卡接力');
  }
  const diskCheck = await verifyLastSyncedCheckpointOnDiskAsync(sourceRecord);
  if (!diskCheck.ok || !diskCheck.record) return skip({ failureKind: 'disconnect', relayEligible: false }, diskCheck.reason || '无已核验的本机检查点，禁止触发断卡接力');

  const verified = diskCheck.record;
  const recoveryKey = `recover:${opts.run.id}:${verified.sha256.slice(0, 12)}`;
  const resumeSpec = buildResumeTrainJobSpec(latestRun, verified, opts.nextRunId ? { nextRunId: opts.nextRunId } : undefined);
  const queueId = pickStr(cfg.queueId);
  const persistedKey = pickStr(lm.recoveryTriggeredKey) ?? pickStr(rm.recoveryTriggeredKey);
  if (persistedKey && (persistedKey === recoveryKey || persistedKey.startsWith(`recover:${opts.run.id}:`))) {
    return makeDeduped(queueId ? 'queue_managed' : 'standalone_enqueued', persistedKey, resumeSpec, pickStr(lm.recoveryQueueId) ?? pickStr(rm.recoveryQueueId) ?? queueId);
  }
  const scope = getRecoveryScope(opts.ctx.runs);
  const prevDone = scope.completed.get(opts.run.id);
  if (prevDone) return makeDeduped(prevDone.mode, prevDone.recoveryKey ?? recoveryKey, resumeSpec, prevDone.queueId);
  const pending = scope.inFlight.get(opts.run.id);
  if (pending) {
    const first = await pending;
    return first.triggered ? makeDeduped(first.mode, first.recoveryKey ?? recoveryKey, resumeSpec, first.queueId) : first;
  }

  const baseMetrics: RecoveryMetricsPatch = { failureKind: 'disconnect', relayEligible: true, lastSyncedCheckpoint: verified, latestCheckpointPath: verified.localPath, latestCheckpoint: verified.fileName };
  if (queueId) {
    persistMetrics(opts.ctx, opts.run.id, { ...baseMetrics, recoveryTriggeredKey: recoveryKey }, persist);
    const res: DisconnectRecoveryResult = { triggered: true, deduplicated: false, mode: 'queue_managed', recoveryKey, queueId, resumeSpec };
    scope.completed.set(opts.run.id, res);
    return res;
  }
  const rawRelay = opts.relayCount ?? cfg.relayCount ?? lm.relayCount ?? 0;
  const relayCount = typeof rawRelay === 'number' && Number.isFinite(rawRelay) && rawRelay > 0 ? Math.floor(rawRelay) : 0;
  const rawCap = opts.maxAutoRelays ?? (typeof cfg.maxAutoRelays === 'number' ? cfg.maxAutoRelays : MAX_AUTO_RELAYS);
  const maxRelays = Math.max(0, Math.min(Number.isFinite(rawCap) ? Math.floor(rawCap) : MAX_AUTO_RELAYS, MAX_AUTO_RELAYS));
  if (relayCount >= maxRelays) return skip({ ...baseMetrics, relayEligible: false }, `已达自动接力上限（${maxRelays} 次），已停止自动接力`, { recoveryKey, resumeSpec });
  const autoRelay = typeof opts.autoRelayOnDisconnect === 'boolean' ? opts.autoRelayOnDisconnect : cfg.autoRelayOnDisconnect === true;
  const workflowPort = opts.workflowPort !== undefined ? opts.workflowPort : (opts.ctx.registry.getWorkflowPort?.() ?? null);
  if (!autoRelay || !workflowPort) {
    persistMetrics(opts.ctx, opts.run.id, { ...baseMetrics, relayEligible: false }, persist);
    return { triggered: false, deduplicated: false, mode: 'manual_only', recoveryKey, resumeSpec, reason: !autoRelay ? '未开启掉卡自动接力，已保留已核验检查点供手动续训' : '未启用任务队列插件，已降级为手动续训' };
  }

  const nextRelay = relayCount + 1;
  const payload: Record<string, unknown> = { ...buildResumeStartPayload(latestRun, verified), relayCount: nextRelay, autoRelayOnDisconnect: true, resumedFromRunId: opts.run.id, recoveryKey };
  const baseTitle = (pickStr(latestRun.title) ?? resumeSpec.jobName).replace(RELAY_TITLE_SUFFIX_RE, '').trim() || opts.run.id;
  persistMetrics(opts.ctx, opts.run.id, baseMetrics, persist);
  const relayCheckpoint = AutoRelayCheckpointSchema.parse(verified);
  const work = (async (): Promise<DisconnectRecoveryResult> => {
    try {
      const enq = await workflowPort.enqueue({
        kind: 'train_resume', title: `${baseTitle}（断卡续训 #${nextRelay}）`.slice(0, 120),
        payload, relayCheckpoint, autoRelayOnDisconnect: true, notifyOnFinish: true,
      });
      const res: DisconnectRecoveryResult = { triggered: true, deduplicated: false, mode: 'standalone_enqueued', recoveryKey, queueId: enq.queueId, resumeSpec };
      persistMetrics(opts.ctx, opts.run.id, { ...baseMetrics, recoveryTriggeredKey: recoveryKey, recoveryQueueId: enq.queueId }, persist);
      scope.completed.set(opts.run.id, res);
      return res;
    } catch (err) {
      persistMetrics(opts.ctx, opts.run.id, { ...baseMetrics, relayEligible: false }, persist);
      return { triggered: false, deduplicated: false, mode: 'manual_only', recoveryKey, resumeSpec, reason: `自动入队接力失败，已降级为手动续训：${redactSecretText(extractErrorText(err) || String(err))}` };
    } finally { scope.inFlight.delete(opts.run.id); }
  })();
  scope.inFlight.set(opts.run.id, work);
  return work;
}
