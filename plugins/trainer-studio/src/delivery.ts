import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { ComputeProvider, ComputeSession, PluginContext, RunRecord, StorageCloudProvider, TrainingEngine } from '@stelaxis/plugin-sdk';
import { classifyArtifactPath, computeFileSha256, normalizeArtifactRelPath, type WeightFingerprint } from './artifactPolicy.js';
import { downloadAndVerifyDeliveryStaging, type DeliveryProgressInfo, type DeliveryStagingErrorCode, type ExcludedWeightFingerprint } from './deliveryChunked.js';
import { commitStagingAtomically, realOrRes, rmSafe, snapshotPreExistingWeights, verifyFrozenDelivery } from './deliveryFiles.js';
import { buildDeliveryRequirements, isDeliveryRequirements, selectDeliveryWeights, type DeliveryRequirements, type GracefulWeightPolicy } from './deliveryRequirements.js';
import { resolveExternalTargets, runExternalTargets } from './deliveryTargets.js';
import { buildAndSerializeRunManifest, isSafeArtifactPathForRecord, readTrainingSecrets, redactManifestText, type RunManifestArtifactEntry } from './manifestRedaction.js';
import type { ActiveRunControl, TrainerRunMetrics } from './monitor.js';
import { sanitizeJobName } from './policy.js';

export type DeliveryTargetId = 'local' | 'remote_drive' | 'storage_local' | 'comfy_lora' | 'cloud_drive';
export interface DeliveryTargetFailure { target: DeliveryTargetId; error: string; }
export interface DeliveryArchiveTargetsConfig { storageLocalDir?: string; comfyLoraDir?: string; cloudDriveSubdir?: string; }
export interface RunDeliveryState {
  deliveryVerified: boolean; archivedAllRequiredTargets: boolean; requiredTargets: DeliveryTargetId[];
  completedTargets: DeliveryTargetId[]; failedTargets: DeliveryTargetFailure[]; manifestPath?: string;
  primaryWeight?: { file: string; bytes: number; sha256: string }; totalWeightBytes?: number;
  loraFiles: string[]; comfyImported: boolean; deliveredEventEmitted: boolean; retryable: boolean; deliveredAt?: string;
  requirements?: DeliveryRequirements; manifestSha256?: string;
}
export interface ExecuteDeliveryTransactionOptions {
  ctx: PluginContext; run: RunRecord; ctrl: ActiveRunControl; provider: ComputeProvider; session: ComputeSession;
  remoteOutputDir: string; remoteRunDir?: string; localOutputDir: string; localOutputRoot?: string;
  useDrive: boolean; driveOutputDir?: string; engine?: TrainingEngine | null; engineRef?: string;
  storageProvider?: StorageCloudProvider | null; archiveTargets?: DeliveryArchiveTargetsConfig; requireExternalArchive?: boolean;
  resumeInputFingerprint?: WeightFingerprint | null; excludeWeightFingerprints?: readonly ExcludedWeightFingerprint[];
  requireCompleteDelivery?: boolean; gracefulWeightPolicy?: GracefulWeightPolicy; strictRecovery?: boolean; chunkBytes?: number;
  frozenRequirements?: DeliveryRequirements; frozenTargets?: readonly DeliveryTargetId[];
  minFreeDiskBytes?: number; getFreeDiskBytes?: (targetPath: string) => number | Promise<number>;
  secrets?: readonly (string | undefined)[]; onProgress?: (info: DeliveryProgressInfo) => void;
}
export interface DeliveryTransactionResult {
  ok: boolean; deliveryState: RunDeliveryState; downloadedLocal: boolean; syncedDrive: boolean;
  localOutputPath?: string; driveOutputPath?: string; loraFiles: string[]; comfyImported: boolean;
  failureReason?: string; errorCode?: DeliveryStagingErrorCode; driveReadbackVerified?: boolean; driveFlushFailed?: boolean;
}
export interface RetryDeliveryArchiveOptions {
  ctx: PluginContext; runId: string; localOutputRoot?: string; provider?: ComputeProvider | null; session?: ComputeSession | null;
  storageProvider?: StorageCloudProvider | null; archiveTargets?: DeliveryArchiveTargetsConfig;
  getFreeDiskBytes?: (targetPath: string) => number | Promise<number>; secrets?: readonly (string | undefined)[];
}
export interface RetryDeliveryArchiveResult {
  ok: boolean; status: number; runId: string; alreadyDelivered: boolean;
  retriedTargets: DeliveryTargetId[]; deliveryState?: RunDeliveryState; error?: string;
}
const VALID_TARGETS: ReadonlySet<string> = new Set<DeliveryTargetId>(['local', 'remote_drive', 'storage_local', 'comfy_lora', 'cloud_drive']);
const ACTIVE_STATUSES: ReadonlySet<string> = new Set(['preflight', 'downloading', 'grabbing', 'mounting', 'awaiting_auth', 'uploading', 'installing', 'running', 'finishing', 'cancelling']);
const [emittedByRuns, retryLocksByRuns] = [new WeakMap<object, Set<string>>(), new WeakMap<object, Map<string, Promise<RetryDeliveryArchiveResult>>>()];
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const scoped = <V>(wm: WeakMap<object, V>, ctx: PluginContext, make: () => V): V => { const k = (ctx.runs as object | undefined) ?? (ctx as object); let v = wm.get(k); if (!v) { v = make(); wm.set(k, v); } return v; };

export function readRunDeliveryState(run: RunRecord | null | undefined): RunDeliveryState | null {
  const raw = (run?.metrics as (TrainerRunMetrics & { deliveryState?: unknown }) | undefined)?.deliveryState;
  if (!isRec(raw) || typeof raw.deliveryVerified !== 'boolean' || typeof raw.archivedAllRequiredTargets !== 'boolean') return null;
  const toT = (v: unknown): DeliveryTargetId[] => Array.isArray(v) ? v.filter((x): x is DeliveryTargetId => typeof x === 'string' && VALID_TARGETS.has(x)) : [];
  const failed = Array.isArray(raw.failedTargets) ? raw.failedTargets.filter((x): x is DeliveryTargetFailure => isRec(x) && typeof x.target === 'string' && VALID_TARGETS.has(x.target) && typeof x.error === 'string') : [];
  const pw = isRec(raw.primaryWeight) && typeof raw.primaryWeight.file === 'string' && typeof raw.primaryWeight.bytes === 'number' && typeof raw.primaryWeight.sha256 === 'string' ? { file: raw.primaryWeight.file, bytes: raw.primaryWeight.bytes, sha256: raw.primaryWeight.sha256 } : undefined;
  return {
    deliveryVerified: raw.deliveryVerified, archivedAllRequiredTargets: raw.archivedAllRequiredTargets,
    requiredTargets: toT(raw.requiredTargets), completedTargets: toT(raw.completedTargets), failedTargets: failed,
    ...(typeof raw.manifestPath === 'string' ? { manifestPath: raw.manifestPath } : {}), ...(pw ? { primaryWeight: pw } : {}),
    ...(typeof raw.totalWeightBytes === 'number' ? { totalWeightBytes: raw.totalWeightBytes } : {}),
    loraFiles: Array.isArray(raw.loraFiles) ? raw.loraFiles.filter((x): x is string => typeof x === 'string') : [],
    comfyImported: Boolean(raw.comfyImported), deliveredEventEmitted: Boolean(raw.deliveredEventEmitted), retryable: Boolean(raw.retryable),
    ...(typeof raw.deliveredAt === 'string' ? { deliveredAt: raw.deliveredAt } : {}),
    ...(isDeliveryRequirements(raw.requirements) ? { requirements: raw.requirements } : {}),
    ...(typeof raw.manifestSha256 === 'string' && /^[0-9a-f]{64}$/.test(raw.manifestSha256) ? { manifestSha256: raw.manifestSha256 } : {}),
  };
}

function resolveOutputRoot(ctx: PluginContext, explicitRoot?: string): string {
  if (typeof explicitRoot === 'string' && explicitRoot.trim()) return path.resolve(explicitRoot.trim());
  try { const c = typeof ctx.settings?.getCore === 'function' ? ctx.settings.getCore<string>('outputDir', '') : ''; if (typeof c === 'string' && c.trim()) return path.resolve(c.trim()); } catch { /* ignore */ }
  return typeof ctx.appDataRoot === 'string' && ctx.appDataRoot.trim() ? path.resolve(ctx.appDataRoot, 'output') : '';
}
function toDeliveredLoraPaths(relWeights: readonly string[], localOutputDir: string, outputRoot: string): string[] {
  const relDir = outputRoot ? path.relative(realOrRes(outputRoot), realOrRes(localOutputDir)).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
  const inside = Boolean(relDir) && !relDir.startsWith('..') && !path.isAbsolute(relDir);
  return relWeights.map((raw) => { const c = normalizeArtifactRelPath(raw); return !c ? '' : inside ? `${relDir}/${c}` : c; }).filter(Boolean);
}
function safeDeliveryRequirements(requirements: DeliveryRequirements, safePath: (value: string) => boolean): DeliveryRequirements | undefined {
  const { remoteOutputDir, remoteRunDir, localOutputDir, driveOutputDir, gracefulWeightPolicy } = requirements;
  if ([remoteOutputDir, remoteRunDir, localOutputDir, driveOutputDir].some((p) => p && !safePath(p))) return undefined;
  const resume = requirements.resumeInputFingerprint;
  if (resume && (!safePath(resume.baseName) || (resume.remoteRelPath && !safePath(resume.remoteRelPath)))) return undefined;
  return {
    ...requirements,
    expectedSamplePaths: requirements.expectedSamplePaths.filter(safePath),
    excludeWeightFingerprints: requirements.excludeWeightFingerprints.filter((entry) => !entry.relPath || safePath(entry.relPath)),
    ...(gracefulWeightPolicy ? { gracefulWeightPolicy: {
      ...gracefulWeightPolicy, knownBeforeStop: gracefulWeightPolicy.knownBeforeStop.filter(safePath),
      expectedCheckpoint: safePath(gracefulWeightPolicy.expectedCheckpoint) ? gracefulWeightPolicy.expectedCheckpoint : '',
    } } : {}),
  };
}
function persistAndMaybeEmit(ctx: PluginContext, runId: string, jobName: string, state: RunDeliveryState, opts: { status?: RunRecord['status']; localOut?: string; driveOut?: string; message?: string }): void {
  const emitted = scoped(emittedByRuns, ctx, () => new Set<string>());
  const shouldEmit = state.deliveryVerified && state.archivedAllRequiredTargets && !state.deliveredEventEmitted && !emitted.has(runId);
  if (shouldEmit) { emitted.add(runId); state.deliveredEventEmitted = true; }
  const metrics = { deliveryState: state, ...(opts.localOut ? { localOutputPath: opts.localOut } : {}), ...(opts.driveOut ? { driveOutputPath: opts.driveOut } : {}), ...(opts.message ? { message: opts.message } : {}) } as TrainerRunMetrics;
  ctx.runs.updateRun(runId, opts.status ? { status: opts.status, metrics } : { metrics });
  if (shouldEmit) ctx.events.emit({ type: 'train.artifact.delivered', runId, jobName: redactManifestText(jobName, readTrainingSecrets(ctx)), loraFiles: [...state.loraFiles], comfyImported: state.comfyImported });
}

function prepareDelivery(opts: ExecuteDeliveryTransactionOptions) {
  const { ctx } = opts;
  const run = (typeof ctx.runs.getRun === 'function' ? ctx.runs.getRun(opts.run.id) : null) ?? opts.run;
  const cfg = isRec(run.config) ? run.config : {};
  const jobName = (typeof cfg.jobName === 'string' && cfg.jobName.trim()) ? cfg.jobName.trim() : run.title;
  const safeJobName = sanitizeJobName(jobName, run.id);
  const strictRecovery = opts.strictRecovery !== false;
  const requirements = opts.frozenRequirements ?? buildDeliveryRequirements({
    ...opts, run,
    excludeWeightFingerprints: opts.excludeWeightFingerprints ?? (strictRecovery ? snapshotPreExistingWeights(opts.localOutputDir) : []),
  });
  const storageProvider = opts.storageProvider !== undefined ? opts.storageProvider : (ctx.registry?.getStorageProvider?.() ?? null);
  const extTargets = resolveExternalTargets(run, requirements.localOutputDir, safeJobName, opts.archiveTargets);
  const requiredTargets: DeliveryTargetId[] = opts.frozenTargets ? [...opts.frozenTargets] : ['local', ...(opts.useDrive ? ['remote_drive' as const] : [])];
  const extList: DeliveryTargetId[] = [...(extTargets.storageLocalDir ? ['storage_local' as const] : []), ...(extTargets.comfyLoraDir ? ['comfy_lora' as const] : []), ...(extTargets.cloudDriveSubdir ? ['cloud_drive' as const] : [])];
  if (!opts.frozenTargets) {
    if (storageProvider || opts.requireExternalArchive === true || cfg.requireExternalArchive === true) requiredTargets.push(...extList);
    else if (extList.length > 0) ctx.runs.appendLog(run.id, 'info', '[i] 未启用 storage-cloud 插件，已平滑降级跳过外部归档目标');
  }
  return { run, cfg, jobName, safeJobName, strictRecovery, requirements, storageProvider, extTargets, requiredTargets };
}

function failLocalDelivery(
  ctx: PluginContext, runId: string, requiredTargets: DeliveryTargetId[], requirements: DeliveryRequirements | undefined,
  reason: string, retryable: boolean, errorCode?: DeliveryStagingErrorCode,
): DeliveryTransactionResult {
  const state: RunDeliveryState = { deliveryVerified: false, archivedAllRequiredTargets: false, requiredTargets, completedTargets: [],
    failedTargets: [{ target: 'local', error: reason }], loraFiles: [], comfyImported: false, deliveredEventEmitted: false, retryable, requirements };
  ctx.runs.updateRun(runId, { metrics: { deliveryState: state } as TrainerRunMetrics });
  return { ok: false, deliveryState: state, downloadedLocal: false, syncedDrive: false, loraFiles: [], comfyImported: false, failureReason: reason, ...(errorCode ? { errorCode } : {}) };
}

export function recordBlockedDelivery(opts: ExecuteDeliveryTransactionOptions, reason: string): DeliveryTransactionResult {
  const { run, requiredTargets, requirements } = prepareDelivery(opts);
  const secrets = [...readTrainingSecrets(opts.ctx), ...(opts.secrets ?? [])];
  const safe = safeDeliveryRequirements(requirements, (p) => isSafeArtifactPathForRecord(p, secrets));
  return failLocalDelivery(opts.ctx, run.id, requiredTargets, safe, redactManifestText(reason, secrets), Boolean(safe) && !opts.ctrl.cancelled && !opts.ctrl.abort.signal.aborted);
}

export async function executeDeliveryTransaction(opts: ExecuteDeliveryTransactionOptions): Promise<DeliveryTransactionResult> {
  const { ctx, ctrl, provider, session } = opts;
  const { run, cfg, jobName, safeJobName, strictRecovery, requirements: rawRequirements, storageProvider, extTargets, requiredTargets } = prepareDelivery(opts);
  const secrets = [...readTrainingSecrets(ctx), ...(opts.secrets ?? [])];
  const redact = (text: string) => redactManifestText(text, secrets);
  const canRecordArtifactPath = (value: string) => isSafeArtifactPathForRecord(value, secrets);
  const requirements = safeDeliveryRequirements(rawRequirements, canRecordArtifactPath);
  if (!requirements) return failLocalDelivery(ctx, run.id, requiredTargets, undefined, '交付目录含敏感信息，请核对目录配置', false, 'INVALID_PATH');
  const { remoteOutputDir, remoteRunDir, localOutputDir, driveOutputDir, resumeInputFingerprint, requireCompleteDelivery } = requirements;
  const outputRoot = resolveOutputRoot(ctx, opts.localOutputRoot);
  const filterVerifiedWeights = (candidates: readonly string[]) => selectDeliveryWeights(candidates, requirements);
  const failLocal = (reason: string, retryable: boolean, errorCode?: DeliveryStagingErrorCode): DeliveryTransactionResult =>
    failLocalDelivery(ctx, run.id, requiredTargets, requirements, redact(reason), retryable, errorCode);
  const staged = await downloadAndVerifyDeliveryStaging({
    provider, session, remoteOutputDir, remoteRunDir, localOutputDir, runId: run.id, resumeInputFingerprint,
    excludeWeightFingerprints: requirements.excludeWeightFingerprints, signal: ctrl.abort.signal,
    chunkBytes: opts.chunkBytes, minFreeDiskBytes: opts.minFreeDiskBytes, getFreeDiskBytes: opts.getFreeDiskBytes, filterVerifiedWeights,
    canRecordArtifactPath, requireCompleteDelivery, expectedSamplePaths: requirements.expectedSamplePaths,
    requireVerifiedWeights: strictRecovery || requireCompleteDelivery, onProgress: opts.onProgress, onLog: (lvl, msg) => ctx.runs.appendLog(run.id, lvl, redact(msg)),
  });
  if (!staged.ok || !staged.deliveryVerified || ctrl.cancelled || ctrl.abort.signal.aborted) { if (staged.stagingDir) rmSafe(staged.stagingDir); return failLocal(ctrl.cancelled || ctrl.abort.signal.aborted ? '交付已取消' : (staged.error || '产物分片下载或完整性校验失败'), !ctrl.cancelled && !ctrl.abort.signal.aborted, staged.errorCode); }
  let manifestPath: string | undefined, manifestSha256: string | undefined;
  const deliveredAt = new Date().toISOString();
  const verifiedFiles = staged.files.map((file) => ({ file: file.relPath, bytes: file.bytes, sha256: file.sha256 }));
  if (staged.stagingDir && (strictRecovery || staged.files.length > 0)) {
    try {
      const engine = opts.engine ?? (run.engineId ? ctx.registry?.getTrainingEngine?.(run.engineId) : null);
      const engineRef = opts.engineRef?.trim() || (await engine?.getVersionInfo?.().catch(() => null))?.pinnedRef || (typeof cfg.engineRef === 'string' && cfg.engineRef.trim() ? cfg.engineRef.trim() : 'unknown');
      for (const file of staged.files) {
        if (file.kind !== 'log') continue;
        const stream = fs.createReadStream(file.stagingPath, { encoding: 'utf8' });
        try {
          for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
            if (redact(line) !== line) throw new Error('原始训练日志含敏感信息，已阻止交付并保留远端原件');
          }
        } finally { stream.destroy(); }
      }
      const { json } = buildAndSerializeRunManifest({
        runId: run.id, jobName, engineId: run.engineId || String(cfg.engineId || 'unknown'), engineRef, profileId: String(cfg.profileId || cfg.recipeId || 'unknown'),
        datasetName: String(cfg.datasetName || cfg.datasetId || 'unknown'), completedSteps: requirements.gracefulWeightPolicy?.step ?? requirements.completedStep,
        finalLoss: typeof run.metrics?.loss === 'number' ? run.metrics.loss : null, config: cfg,
        artifacts: verifiedFiles, deliveredAt, secrets,
      });
      const stagedManifest = path.join(staged.stagingDir, 'run_manifest.json');
      fs.writeFileSync(stagedManifest, json, 'utf8');
      manifestSha256 = computeFileSha256(stagedManifest);
      if (ctrl.cancelled || ctrl.abort.signal.aborted) throw new Error('交付已取消');
      commitStagingAtomically(staged.stagingDir, localOutputDir);
      manifestPath = path.join(path.resolve(localOutputDir), 'run_manifest.json');
    } catch (err) { rmSafe(staged.stagingDir); const reason = redact(errMsg(err)); ctx.runs.appendLog(run.id, 'error', `[!] 本地原子交付或清单审计失败：${reason}`); return failLocal(reason, !ctrl.cancelled && !ctrl.abort.signal.aborted); }
  } else if (staged.stagingDir) { rmSafe(staged.stagingDir); }
  const loraFiles = toDeliveredLoraPaths(staged.loraFiles, localOutputDir, outputRoot), completed: DeliveryTargetId[] = ['local'];
  const externalTargets = requiredTargets.filter((target) => target !== 'local');
  const extRes = await runExternalTargets(externalTargets, {
    ctx, run, ctrl, jobName, safeJobName, localOutputDir, remoteOutputDir, driveOutputDir, provider, session, storageProvider,
    extTargets, resumeFp: resumeInputFingerprint, filterVerifiedWeights, manifestSha256, verifiedFiles, secrets,
    expectedWeights: requireCompleteDelivery ? verifiedFiles.filter((file) => classifyArtifactPath(file.file).ok) : undefined,
  });
  if (ctrl.cancelled || ctrl.abort.signal.aborted) return failLocal('交付已取消', false);
  const localError = externalTargets.length > 0 ? checkCommittedLocal(localOutputDir, run.id, manifestSha256) : undefined;
  if (localError) {
    completed.splice(completed.indexOf('local'), 1);
    extRes.failed.push({ target: 'local', error: redact(localError) });
  }
  for (const target of extRes.completed) if (!completed.includes(target)) completed.push(target);
  const allOk = requiredTargets.every((target) => completed.includes(target)) && extRes.failed.length === 0;
  const state: RunDeliveryState = {
    deliveryVerified: !localError, archivedAllRequiredTargets: allOk, requiredTargets, completedTargets: completed, failedTargets: extRes.failed,
    ...(manifestPath ? { manifestPath } : {}), ...(staged.primaryWeight ? { primaryWeight: staged.primaryWeight } : {}), totalWeightBytes: staged.totalWeightBytes,
    loraFiles, comfyImported: extRes.comfyImported, deliveredEventEmitted: false, retryable: !allOk, requirements, manifestSha256, ...(allOk ? { deliveredAt } : {}),
  };
  const syncedDrive = completed.includes('remote_drive');
  const localOut = !localError && (strictRecovery || staged.files.length > 0 || fs.existsSync(localOutputDir)) ? localOutputDir : undefined;
  const driveOut = syncedDrive ? driveOutputDir : undefined;
  persistAndMaybeEmit(ctx, run.id, jobName, state, { localOut, driveOut });
  const failureReason = allOk ? undefined : extRes.failed.map((f) => `${f.target}: ${f.error}`).join('；');
  return { ok: allOk, deliveryState: state, downloadedLocal: !localError, syncedDrive, localOutputPath: localOut, driveOutputPath: driveOut, loraFiles, comfyImported: state.comfyImported, ...(failureReason ? { failureReason } : {}), driveReadbackVerified: extRes.driveReadbackVerified, driveFlushFailed: extRes.driveFlushFailed };
}

function checkCommittedLocal(localOutputDir: string, runId: string, manifestSha256?: string): string | undefined {
  if (!manifestSha256) return '缺少原始清单摘要，无法核验本机产物';
  try { verifyFrozenDelivery(localOutputDir, runId, manifestSha256); }
  catch (error) { return '本机产物与冻结清单不符，请从原副本恢复后重试并保留云卡：' + errMsg(error); }
  return undefined;
}

export async function retryDeliveryArchive(opts: RetryDeliveryArchiveOptions): Promise<RetryDeliveryArchiveResult> {
  const { ctx } = opts, runId = opts.runId.trim();
  const secrets = [...readTrainingSecrets(ctx), ...(opts.secrets ?? [])];
  const redact = (text: string) => redactManifestText(text, secrets);
  const failR = (status: number, error: string, retriedTargets: DeliveryTargetId[] = [], deliveryState?: RunDeliveryState): RetryDeliveryArchiveResult => ({ ok: false, status, runId, alreadyDelivered: false, retriedTargets, ...(deliveryState ? { deliveryState } : {}), error });
  if (!runId) return failR(400, '缺少任务 ID');
  const locks = scoped(retryLocksByRuns, ctx, () => new Map<string, Promise<RetryDeliveryArchiveResult>>());
  const work = (locks.get(runId) ?? Promise.resolve()).then(async (): Promise<RetryDeliveryArchiveResult> => {
    const run = ctx.runs.getRun(runId);
    if (!run || run.pluginId !== ctx.pluginId) return failR(404, '找不到指定的训练任务');
    if (ACTIVE_STATUSES.has(run.status)) return failR(409, `任务当前处于 ${run.status} 状态，暂不可重试交付`);
    const stored = readRunDeliveryState(run);
    const safePath = (value: string) => isSafeArtifactPathForRecord(value, secrets);
    if (stored && (stored.loraFiles.some((file) => !safePath(file))
      || (stored.manifestPath && !safePath(stored.manifestPath))
      || (stored.primaryWeight && !safePath(stored.primaryWeight.file)))) {
      return failR(409, '历史交付记录含敏感产物路径，请核对原件');
    }
    const requirements = stored?.requirements ? safeDeliveryRequirements(stored.requirements, safePath) : undefined;
    if (stored?.requirements && !requirements) return failR(409, '交付目录含敏感信息，请核对目录配置');
    const prev = stored ? {
      ...stored, requirements, failedTargets: stored.failedTargets.map((item) => ({ ...item, error: redact(item.error) })),
    } : null;
    if (run.status !== 'completed' && run.status !== 'failed') return failR(409, '该任务的终态不允许重试交付');
    if (!prev || !requirements?.requireCompleteDelivery) return failR(409, '缺少完整的原始交付校验条件，请保留云卡并核对本机和远端产物', [], prev ?? undefined);
    const { remoteOutputDir, remoteRunDir, localOutputDir, driveOutputDir, resumeInputFingerprint } = requirements;
    const provider = opts.provider !== undefined ? opts.provider : ctx.registry?.getComputeProvider?.(run.providerId);
    const session = opts.session !== undefined ? opts.session : run.session;
    const ctrl: ActiveRunControl = { runId: run.id, abort: new AbortController(), cancelled: false, stopSessionRequested: false };
    const completedSet = new Set(prev.completedTargets), pending = prev.requiredTargets.filter((target) => target !== 'local' && !completedSet.has(target));
    if (!prev.manifestSha256) {
      if (prev.deliveryVerified || !prev.retryable) return failR(409, '缺少原始清单摘要，无法确认本机交付；请保留云卡并核对产物', [], prev);
      if (!provider || !session) return failR(409, '云端会话不可用，无法重新验证原训练产物；请保留云卡并核对产物', ['local', ...pending], prev);
      const res = await executeDeliveryTransaction({
        ctx, run, ctrl, provider, session, remoteOutputDir, remoteRunDir, localOutputDir,
        localOutputRoot: opts.localOutputRoot, useDrive: prev.requiredTargets.includes('remote_drive'), driveOutputDir,
        storageProvider: opts.storageProvider, archiveTargets: opts.archiveTargets, getFreeDiskBytes: opts.getFreeDiskBytes, secrets: opts.secrets,
        frozenRequirements: requirements, frozenTargets: prev.requiredTargets,
      });
      if (res.ok) ctx.runs.updateRun(run.id, { status: 'completed', metrics: { message: '重试交付成功，全部必需目标已落盘' } });
      const retried = ['local' as const, ...pending];
      return res.ok ? { ok: true, status: 200, runId, alreadyDelivered: false, retriedTargets: retried, deliveryState: res.deliveryState }
        : failR(502, res.failureReason || '重试交付失败', retried, res.deliveryState);
    }
    let verifiedFiles: RunManifestArtifactEntry[];
    try {
      verifiedFiles = verifyFrozenDelivery(localOutputDir, runId, prev.manifestSha256);
      if (verifiedFiles.some((file) => !isSafeArtifactPathForRecord(file.file, secrets))) throw new Error('冻结清单包含敏感产物路径');
    }
    catch (err) {
      const message = '本机产物与冻结清单不符，请从原副本恢复后重试并保留云卡：'+redact(errMsg(err));
      completedSet.delete('local');
      const nextState: RunDeliveryState = { ...prev, deliveryVerified: false, archivedAllRequiredTargets: false, completedTargets: [...completedSet],
        failedTargets: [{ target: 'local', error: message }, ...prev.failedTargets.filter((item) => item.target !== 'local')], retryable: true };
      ctx.runs.updateRun(run.id, { status: 'failed', metrics: { deliveryState: nextState, message } as TrainerRunMetrics });
      return failR(409, message, [], nextState);
    }
    if (prev.deliveryVerified && prev.archivedAllRequiredTargets && prev.deliveredEventEmitted) return { ok: true, status: 200, runId, alreadyDelivered: true, retriedTargets: [], deliveryState: prev };
    completedSet.add('local');
    const cfg = isRec(run.config) ? run.config : {};
    const jobName = (typeof cfg.jobName === 'string' && cfg.jobName.trim()) ? cfg.jobName.trim() : run.title;
    const safeJobName = sanitizeJobName(jobName, run.id);
    const storageProvider = opts.storageProvider !== undefined ? opts.storageProvider : (ctx.registry?.getStorageProvider?.() ?? null);
    const extRes = await runExternalTargets(pending, {
      ctx, run, ctrl, jobName, safeJobName, localOutputDir, remoteOutputDir, driveOutputDir, provider, session, storageProvider,
      extTargets: resolveExternalTargets(run, localOutputDir, safeJobName, opts.archiveTargets), resumeFp: resumeInputFingerprint,
      filterVerifiedWeights: (candidates) => selectDeliveryWeights(candidates, requirements),
      manifestSha256: prev.manifestSha256, verifiedFiles, secrets,
      expectedWeights: requirements.requireCompleteDelivery ? verifiedFiles.filter((f) => classifyArtifactPath(f.file).ok) : undefined,
    });
    for (const target of extRes.completed) completedSet.add(target);
    const localError = pending.length > 0 ? checkCommittedLocal(localOutputDir, run.id, prev.manifestSha256) : undefined;
    if (localError) {
      completedSet.delete('local');
      extRes.failed.push({ target: 'local', error: redact(localError) });
    }
    const completedTargets = prev.requiredTargets.filter((t) => completedSet.has(t)), allOk = prev.requiredTargets.every((t) => completedSet.has(t)) && extRes.failed.length === 0;
    const nextState: RunDeliveryState = { ...prev, deliveryVerified: !localError, archivedAllRequiredTargets: allOk, completedTargets, failedTargets: extRes.failed, comfyImported: prev.comfyImported || extRes.comfyImported, retryable: !allOk, ...(allOk ? { deliveredAt: prev.deliveredAt ?? new Date().toISOString() } : {}) };
    const driveOut = completedSet.has('remote_drive') && driveOutputDir ? driveOutputDir : undefined;
    if (allOk) { persistAndMaybeEmit(ctx, run.id, jobName, nextState, { status: 'completed', localOut: localOutputDir, driveOut, message: '重试归档交付完成，全部必需目标已落盘' }); return { ok: true, status: 200, runId, alreadyDelivered: false, retriedTargets: pending, deliveryState: nextState }; }
    const errSummary = extRes.failed.map((f) => `${f.target}: ${f.error}`).join('；') || '部分必需归档目标仍未成功';
    persistAndMaybeEmit(ctx, run.id, jobName, nextState, { driveOut, message: `重试归档仍有目标失败：${errSummary}` });
    return failR(502, errSummary, pending, nextState);
  });
  const tracked = work.finally(() => { if (locks.get(runId) === tracked) locks.delete(runId); });
  locks.set(runId, tracked);
  return tracked;
}
