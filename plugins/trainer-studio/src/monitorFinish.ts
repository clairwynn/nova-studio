import fs from 'node:fs';
import path from 'node:path';
import type { ComputeProvider, ComputeSession, PluginContext, RunRecord } from '@nova/plugin-sdk';
import { classifyArtifactPath, computeFileSha256, DELIVERABLE_WEIGHT_EXTS, isUnchangedResumeInput, normalizeArtifactRelPath, parseWeightStep, resolveResumeInputFingerprint, type WeightFingerprint } from './artifactPolicy.js';
import { syncOutputsToDrive } from './driveSync.js';
import type { ActiveRunControl, GracefulStopOutcome, TrainerRunMetrics } from './monitor.js';
import { isDownloadNonEmpty, isProtectedGpu, shouldAutoStopAfterFinish } from './policy.js';
export { parseWeightStep } from './artifactPolicy.js';
const BAD_GRACEFUL_OUTCOMES: ReadonlySet<GracefulStopOutcome> = new Set(['forced_kill', 'timed_out', 'not_running', 'failed']);
const MAX_SCAN_DEPTH = 16;

export interface FinishMonitorOptions {
  ctx: PluginContext; run: RunRecord; ctrl: ActiveRunControl; provider: ComputeProvider; session: ComputeSession;
  remoteOutputDir: string; useDrive: boolean; driveOutputDir?: string; localOutputDir: string; requireVerifiedRecovery?: boolean;
}
export interface LocalArtifactCheckResult { checkedOnDisk: boolean; nonEmptyFileCount: number; loraFiles: string[]; }
interface ScannedWeight { rel: string; fullPath: string; size: number; mtimeMs: number; }
interface WeightSnap { size: number; mtimeMs: number; sha256: string; }
interface LocalScanResult extends LocalArtifactCheckResult { weights: ScannedWeight[]; rejectedNonModelCount: number; rejectedCorruptCount: number; }
interface LocalDownloadOutcome { downloadedLocal: boolean; loraFiles: string[]; failureReason?: string; }

const normCmp = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const withSep = (p: string): string => (p.endsWith(path.sep) ? p : p + path.sep);

function scanLocalOutputDir(localOutputDir: string): LocalScanResult {
  const empty: LocalScanResult = { checkedOnDisk: false, nonEmptyFileCount: 0, loraFiles: [], weights: [], rejectedNonModelCount: 0, rejectedCorruptCount: 0 };
  if (!localOutputDir) return empty;
  let rootLstat: fs.Stats;
  try { rootLstat = fs.lstatSync(localOutputDir); } catch { return empty; }
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) return { ...empty, checkedOnDisk: true };
  let realRoot: string;
  try { realRoot = fs.realpathSync(localOutputDir); } catch { return { ...empty, checkedOnDisk: true }; }
  const rootPrefix = withSep(normCmp(realRoot));
  const visitedDirs = new Set<string>([normCmp(realRoot)]);
  const [loraFiles, weights] = [[] as string[], [] as ScannedWeight[]];
  let [nonEmptyFileCount, rejectedNonModelCount, rejectedCorruptCount] = [0, 0, 0];

  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (depth > MAX_SCAN_DEPTH) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const [full, rel] = [path.join(dir, ent.name), relPrefix ? `${relPrefix}/${ent.name}` : ent.name];
      try {
        if (ent.isDirectory()) {
          const subCmp = normCmp(fs.realpathSync(full));
          if (!subCmp.startsWith(rootPrefix) || visitedDirs.has(subCmp)) continue;
          visitedDirs.add(subCmp); walk(full, rel, depth + 1);
        } else if (ent.isFile()) {
          const st = fs.lstatSync(full);
          if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || !normCmp(fs.realpathSync(full)).startsWith(rootPrefix)) continue;
          nonEmptyFileCount += 1;
          const cls = classifyArtifactPath(rel, { fullPath: full });
          if (cls.ok) { loraFiles.push(rel); weights.push({ rel, fullPath: full, size: st.size, mtimeMs: st.mtimeMs }); }
          else if (cls.kind === 'corrupt_safetensors' || cls.kind === 'corrupt_archive') rejectedCorruptCount += 1;
          else if (cls.kind === 'non_model_state' || cls.kind === 'optimizer_archive' || (cls.kind === 'excluded_dir' && DELIVERABLE_WEIGHT_EXTS.has(path.extname(ent.name).toLowerCase()))) rejectedNonModelCount += 1;
        }
      } catch { continue; }
    }
  };
  walk(localOutputDir, '', 0);
  return { checkedOnDisk: true, nonEmptyFileCount, loraFiles, weights, rejectedNonModelCount, rejectedCorruptCount };
}

export function verifyDownloadedOutputDir(localOutputDir: string): LocalArtifactCheckResult {
  const { checkedOnDisk, nonEmptyFileCount, loraFiles } = scanLocalOutputDir(localOutputDir);
  return { checkedOnDisk, nonEmptyFileCount, loraFiles };
}

function snapshotLocalWeights(localOutputDir: string): Map<string, WeightSnap> {
  const snap = new Map<string, WeightSnap>();
  for (const w of scanLocalOutputDir(localOutputDir).weights) {
    try { snap.set(w.rel, { size: w.size, mtimeMs: w.mtimeMs, sha256: computeFileSha256(w.fullPath) }); } catch { continue; }
  }
  return snap;
}

function getGracefulFailureReason(ctrl: ActiveRunControl): string | null {
  if (ctrl.gracefulStopFailed) return ctrl.gracefulStopFailed;
  if (ctrl.gracefulStopOutcome && BAD_GRACEFUL_OUTCOMES.has(ctrl.gracefulStopOutcome)) {
    return ctrl.gracefulStopOutcome === 'forced_kill' || ctrl.gracefulStopOutcome === 'timed_out'
      ? '优雅早停等待超时或被迫终止，无法确认当前步权重已保存（已保留云卡）' : '优雅早停未确认训练进程正常保存当前步权重（已保留云卡）';
  }
  if (ctrl.gracefulStopRequested && ctrl.gracefulStopSucceeded === false && !ctrl.gracefulStopCommandSent && ctrl.gracefulStopOutcome !== 'exited_gracefully') {
    return '优雅早停未确认完成，无法确认当前步权重已保存（已保留云卡）';
  }
  return null;
}

function filterVerifiedWeights(candidates: readonly string[], opts: FinishMonitorOptions): string[] {
  const modelOnly = candidates.filter((rel) => classifyArtifactPath(rel).ok);
  if (modelOnly.length === 0) return [];
  if (!opts.ctrl.gracefulStopRequested) return modelOnly;
  if (getGracefulFailureReason(opts.ctrl)) return [];
  const { ctx, run, ctrl } = opts;
  const latestRun = typeof ctx.runs.getRun === 'function' ? (ctx.runs.getRun(run.id) ?? run) : run;
  const [lm, rm] = [(latestRun.metrics ?? {}) as TrainerRunMetrics, (run.metrics ?? {}) as TrainerRunMetrics];
  const stepOf = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const currentStep = Math.max(stepOf(lm.step), stepOf(rm.step), stepOf(ctrl.gracefulStopStep));
  const preSet = new Set<string>();
  for (const item of ctrl.preGracefulCheckpoints ?? []) {
    const clean = normalizeArtifactRelPath(item).toLowerCase();
    if (clean) { preSet.add(clean); preSet.add(path.posix.basename(clean)); }
  }
  const isPre = (p: string): boolean => { const c = normalizeArtifactRelPath(p).toLowerCase(); return Boolean(c) && (preSet.has(c) || preSet.has(path.posix.basename(c))); };
  const expRaw = (typeof lm.latestCheckpoint === 'string' && lm.latestCheckpoint.trim()) || (typeof rm.latestCheckpoint === 'string' && rm.latestCheckpoint.trim()) || '';
  const expBase = expRaw ? path.posix.basename(normalizeArtifactRelPath(expRaw)).toLowerCase() : '';
  const expStep = expBase ? parseWeightStep(expBase) : undefined;
  const expActive = Boolean(expBase) && !isPre(expRaw) && (expStep === undefined || currentStep <= 0 || expStep >= currentStep);
  const reqStep = Math.max(currentStep, expActive && expStep !== undefined ? expStep : 0);
  const hasExp = expActive && modelOnly.some((rel) => path.posix.basename(normalizeArtifactRelPath(rel)).toLowerCase() === expBase);
  const remoteOk = ctrl.gracefulStopOutcome === 'exited_gracefully' || ctrl.gracefulStopSucceeded === true || ctrl.gracefulStopCommandSent === true;
  return modelOnly.filter((rel) => {
    const fileStep = parseWeightStep(rel);
    return fileStep !== undefined ? (reqStep <= 0 || fileStep >= reqStep) : (!isPre(rel) && (!expActive || hasExp) && remoteOk);
  });
}

export async function finishCancelledRun(opts: FinishMonitorOptions, duringRecovery = false): Promise<void> {
  const { ctx, run, ctrl, provider, session } = opts;
  const protectedSession = isProtectedGpu(session.hardware, session.gpuName) || Boolean(session.reused);
  const rawStopCard = shouldAutoStopAfterFinish({
    autoStop: run.autoStop, reused: Boolean(session.reused), downloadedLocal: false, syncedDrive: false,
    cancelledByUser: true, stopSessionOnCancel: ctrl.stopSessionRequested, hardware: session.hardware, gpuName: session.gpuName,
  });
  const stopCard = rawStopCard && !protectedSession;
  if (rawStopCard && protectedSession) ctx.runs.appendLog(run.id, 'warn', `[!] 检测到受保护显卡或复用会话（${session.name}），已拦截停卡释放并保留云卡`);
  let releasedOk = false;
  if (stopCard) {
    try { await provider.release(session); releasedOk = true; }
    catch (err) { ctx.runs.appendLog(run.id, 'warn', `[!] 停止训练后释放云卡失败，请前往云端算力页手动确认：${err instanceof Error ? err.message : String(err)}`); }
  }
  const message = duringRecovery
    ? (stopCard ? (releasedOk ? '回收阶段已中止并释放云卡' : '回收阶段已中止（释放云卡时出现警告，请核查）') : '回收阶段已中止（保留云卡）')
    : (stopCard ? (releasedOk ? '已停止训练并释放云卡' : '已停止训练（释放云卡时出现警告，请核查）') : '已停止训练进程（保留云卡）');
  ctx.runs.updateRun(run.id, { status: 'stopped', metrics: { message, autoStopped: releasedOk, authUrl: undefined, authAccountEmail: undefined } });
}

async function downloadOutputsLocally(
  opts: FinishMonitorOptions, strictRecovery: boolean, resumeFp: WeightFingerprint | null,
): Promise<LocalDownloadOutcome> {
  const { ctx, run, ctrl, provider, session, remoteOutputDir, localOutputDir } = opts;
  if (!provider.downloadAndExtractDir || ctrl.cancelled) return { downloadedLocal: false, loraFiles: [] };
  const preSnap = strictRecovery ? snapshotLocalWeights(localOutputDir) : new Map<string, WeightSnap>();
  try {
    const dl = await provider.downloadAndExtractDir(session, remoteOutputDir, localOutputDir, {
      signal: ctrl.abort.signal,
      onProgress: (p) => { ctx.runs.updateRun(run.id, { metrics: { message: `正在分片下载产物：${(p.transferredBytes / (1024 * 1024)).toFixed(1)} / ${(p.totalBytes / (1024 * 1024)).toFixed(1)} MB` } }); },
    });
    if (!isDownloadNonEmpty(dl)) {
      ctx.runs.appendLog(run.id, 'warn', '[!] 远端输出目录为空（0 个产出文件），未计入有效回传');
      return { downloadedLocal: false, loraFiles: [], failureReason: '远端输出目录为空，未核验到有效模型权重（已保留云卡）' };
    }
    const diskCheck = scanLocalOutputDir(localOutputDir);
    if (!diskCheck.checkedOnDisk) {
      if (strictRecovery) {
        ctx.runs.appendLog(run.id, 'error', `[!] 本地产物目录缺失或无法核查，拒绝计入有效回传：${localOutputDir}`);
        return { downloadedLocal: false, loraFiles: [], failureReason: '本地产物目录缺失或无法核查，未核验到有效模型权重（已保留云卡）' };
      }
      ctx.runs.appendLog(run.id, 'info', `[+] 产物已安全下载并 SHA-256 校验通过（${dl.fileCount} 个文件）：${localOutputDir}`);
      return { downloadedLocal: true, loraFiles: [] };
    }
    if (!strictRecovery) {
      const ok = diskCheck.nonEmptyFileCount > 0;
      ctx.runs.appendLog(run.id, ok ? 'info' : 'error', ok ? `[+] 产物已安全下载并校验通过（${diskCheck.nonEmptyFileCount} 个非空文件）：${localOutputDir}` : '[!] 本地产物目录为空、仅含 0 字节文件或存在软链逃逸，未计入有效回传');
      return { downloadedLocal: ok, loraFiles: ok ? diskCheck.loraFiles : [] };
    }
    const freshNonResume: string[] = [];
    let [staleCount, unchangedResumeCount] = [0, 0];
    for (const w of diskCheck.weights) {
      let sha256: string;
      try { sha256 = computeFileSha256(w.fullPath); } catch { continue; }
      const prev = preSnap.get(w.rel);
      if (prev && prev.size === w.size && prev.sha256 === sha256) { staleCount += 1; continue; }
      if (resumeFp && isUnchangedResumeInput({ size: w.size, sha256 }, resumeFp)) { unchangedResumeCount += 1; continue; }
      freshNonResume.push(w.rel);
    }
    if (freshNonResume.length === 0) {
      const failureReason = diskCheck.rejectedCorruptCount > 0 ? '产物核验未通过：检测到截断或损坏的模型文件，未核验到完整有效模型权重（已保留云卡）'
        : unchangedResumeCount > 0 ? '产物核验未通过：仅检测到未变更续训输入，未产出新模型权重（已保留云卡）'
        : staleCount > 0 ? '产物核验未通过：仅检测到本地既有旧权重文件，未核验到本次新产出模型权重（已保留云卡）'
        : diskCheck.rejectedNonModelCount > 0 ? '产物核验未通过：仅检测到优化器或训练状态文件，未发现有效模型权重（已保留云卡）'
        : '产物核验未通过：未核验到本次有效非空模型权重文件（已保留云卡）';
      ctx.runs.appendLog(run.id, 'error', `[!] ${failureReason}`);
      return { downloadedLocal: false, loraFiles: [], failureReason };
    }
    const verified = filterVerifiedWeights(freshNonResume, opts);
    if (verified.length === 0) {
      const failureReason = diskCheck.rejectedCorruptCount > 0
        ? '优雅早停产物核验未通过：检测到截断或损坏的模型文件，且未核验到当前步完整有效模型权重（已保留云卡）'
        : '优雅早停产物核验未通过：未核验到当前步有效模型权重（仅有旧步或非当前步权重，已保留云卡）';
      ctx.runs.appendLog(run.id, 'error', `[!] ${failureReason}`);
      return { downloadedLocal: false, loraFiles: [], failureReason };
    }
    const skipNote = diskCheck.rejectedCorruptCount > 0 ? `，已跳过 ${diskCheck.rejectedCorruptCount} 个截断或损坏文件` : '';
    ctx.runs.appendLog(run.id, 'info', `[+] 产物已安全下载并核验通过（${verified.length} 个完整有效模型权重${skipNote}）：${localOutputDir}`);
    return { downloadedLocal: true, loraFiles: verified };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.runs.appendLog(run.id, 'error', `[!] 本地分片下载失败：${msg}`);
    return { downloadedLocal: false, loraFiles: [], failureReason: `本地分片下载失败（已保留云卡）：${msg}` };
  }
}

const stripKeepSuffix = (text: string): string => text.replace(/（已保留云卡）$/g, '').replace(/（已保留云卡）：/g, '：').trim();

function pickVerificationFailureMessage(ctrl: ActiveRunControl, driveAttempted: boolean, localReason?: string, driveReason?: string): string {
  const [cleanLocal, cleanDrive] = [localReason ? stripKeepSuffix(localReason) : '', driveReason ? stripKeepSuffix(driveReason) : ''];
  const raw = driveAttempted && cleanLocal && cleanDrive ? `${cleanLocal}；${cleanDrive}`
    : (cleanLocal || cleanDrive || (ctrl.gracefulStopRequested ? '优雅早停产物回传失败或未核验到当前步有效模型权重' : '训练产物回传失败或未核验到有效模型权重'));
  return raw.includes('保留云卡') ? raw : `${raw}（已保留云卡）`;
}

function buildCompletionMessage(graceful: boolean, downloadedLocal: boolean, syncedDrive: boolean, driveAttempted: boolean): string {
  const prefix = graceful ? '优雅早停完成，当前步' : '训练完成，';
  if (downloadedLocal && syncedDrive) return `${prefix}本机与 Drive 双副本均已核验并落盘`;
  if (downloadedLocal && driveAttempted) return `${prefix}本机副本已核验并回传（Drive 同步或最终刷新失败，请以本机副本为准）`;
  if (downloadedLocal) return graceful ? '优雅早停完成，当前步模型权重已核验并回传本机' : '训练完成，模型产物已核验并回传本机';
  if (syncedDrive) return `${prefix}仅 Drive 副本已核验并落盘（本地回传未成功，请以 Drive 副本为准）`;
  return '训练完成但回传失败（已保留云卡）';
}

export async function finishCompletedOrGracefulRun(opts: FinishMonitorOptions): Promise<void> {
  const { ctx, run, ctrl, provider, session, remoteOutputDir } = opts;
  const strictRecovery = opts.requireVerifiedRecovery === true || ctrl.gracefulStopRequested === true;
  const failGraceful = (reason: string): void => {
    ctx.runs.appendLog(run.id, 'error', `[!] 优雅早停失败，已保留云卡未自动停卡：${reason}`);
    ctx.runs.updateRun(run.id, { status: 'failed', metrics: { message: reason, autoStopped: false, authUrl: undefined, authAccountEmail: undefined } });
  };
  const preFail = getGracefulFailureReason(ctrl);
  if (preFail) { failGraceful(preFail); return; }
  ctx.runs.updateRun(run.id, {
    status: 'finishing',
    metrics: { message: ctrl.gracefulStopRequested ? '已收到优雅早停退出，正在回传并核验当前步模型权重...' : '训练完成，正在安全回传并核验模型产物...', authUrl: undefined, authAccountEmail: undefined },
  });
  const latestRun = typeof ctx.runs.getRun === 'function' ? (ctx.runs.getRun(run.id) ?? run) : run;
  const resumeFp = resolveResumeInputFingerprint(latestRun, ctrl.resumeInputFingerprint) ?? resolveResumeInputFingerprint(run, ctrl.resumeInputFingerprint);
  const driveAttempted = Boolean(opts.useDrive && opts.driveOutputDir);
  const { syncedDrive, driveWeights, failureReason: driveFailureReason, readbackVerified, flushFailed } = await syncOutputsToDrive({
    ctx, run, ctrl, provider, session, remoteOutputDir, useDrive: opts.useDrive, driveOutputDir: opts.driveOutputDir,
    resumeInputFingerprint: resumeFp, filterVerifiedWeights: (candidates) => filterVerifiedWeights(candidates, opts),
  });
  const { downloadedLocal, loraFiles, failureReason: localFailureReason } = await downloadOutputsLocally(opts, strictRecovery, resumeFp);
  if (ctrl.cancelled) { await finishCancelledRun(opts, true); return; }
  const postFail = getGracefulFailureReason(ctrl);
  if (postFail) { failGraceful(postFail); return; }
  const verifiedRecovered = downloadedLocal || syncedDrive;
  if (strictRecovery && !verifiedRecovered) {
    const failureMsg = pickVerificationFailureMessage(ctrl, driveAttempted, localFailureReason, driveFailureReason);
    ctx.runs.appendLog(run.id, 'error', `[!] 零丢数据守卫生效：${failureMsg}（已保留云卡 ${session.name}，远端产物位于 ${remoteOutputDir}）`);
    ctx.runs.updateRun(run.id, { status: 'failed', metrics: { message: failureMsg, autoStopped: false, localOutputPath: undefined, driveOutputPath: undefined, authUrl: undefined, authAccountEmail: undefined } });
    ctx.events.emit({ type: 'notification', level: 'error', title: `产物回传失败：${run.title}`, body: `${failureMsg}（云卡 ${session.name}）` });
    return;
  }
  if (downloadedLocal && driveAttempted && !syncedDrive) {
    const detail = flushFailed ? (readbackVerified ? '（文件已读回一致但最终落盘刷新失败）' : '（最终落盘刷新失败）') : '';
    ctx.runs.appendLog(run.id, 'warn', `[!] 本机副本已核验并回传，但 Drive 同步或最终刷新失败${detail}，请以本机副本为准${driveFailureReason ? `：${driveFailureReason}` : ''}`);
  } else if (!downloadedLocal && syncedDrive) {
    ctx.runs.appendLog(run.id, 'warn', `[!] 本地回传未成功，仅 Drive 副本已核验并落盘（请以 Drive 副本为准）：${opts.driveOutputDir}`);
  }
  const canAutoStop = !ctrl.gracefulStopInFlight && !getGracefulFailureReason(ctrl) && shouldAutoStopAfterFinish({
    autoStop: run.autoStop, reused: Boolean(session.reused), downloadedLocal, syncedDrive,
    cancelledByUser: false, stopSessionOnCancel: false, hardware: session.hardware, gpuName: session.gpuName,
  });
  let autoStopped = false;
  if (canAutoStop) {
    try { await provider.release(session); autoStopped = true; ctx.runs.appendLog(run.id, 'info', '[+] 有效模型权重已确认落盘，自动停卡释放计费完成'); }
    catch (err) { ctx.runs.appendLog(run.id, 'warn', `[!] 产物已落盘，但自动停卡释放失败，请前往云端算力页手动停止：${err instanceof Error ? err.message : String(err)}`); }
  } else if (run.autoStop && !session.reused && !isProtectedGpu(session.hardware, session.gpuName) && !verifiedRecovered) {
    ctx.runs.appendLog(run.id, 'error', `[!] 零丢数据守卫生效：双路回传均未获得有效文件，已强制保留云卡 ${session.name}（产物位于 ${remoteOutputDir}）`);
  }
  const deliveredFiles = downloadedLocal ? (loraFiles.length > 0 || !syncedDrive ? loraFiles : driveWeights) : driveWeights;
  const message = buildCompletionMessage(Boolean(ctrl.gracefulStopRequested), downloadedLocal, syncedDrive, driveAttempted);
  ctx.runs.updateRun(run.id, {
    status: 'completed',
    metrics: { message, localOutputPath: downloadedLocal ? opts.localOutputDir : undefined, driveOutputPath: syncedDrive ? opts.driveOutputDir : undefined, autoStopped, authUrl: undefined, authAccountEmail: undefined },
  });
  if (verifiedRecovered) {
    const jobName = typeof run.config.jobName === 'string' && run.config.jobName.trim() ? run.config.jobName.trim() : run.title;
    ctx.events.emit({ type: 'train.artifact.delivered', runId: run.id, jobName, loraFiles: deliveredFiles, comfyImported: false });
  }
  const notifyBody = downloadedLocal && syncedDrive ? `本机（${opts.localOutputDir}）与 Drive（${opts.driveOutputDir}）双副本均已核验并落盘`
    : downloadedLocal && driveAttempted ? `本机副本已保存至 ${opts.localOutputDir}（Drive 同步或最终刷新失败，请以本机副本为准）`
    : downloadedLocal ? `产物已保存至 ${opts.localOutputDir}`
    : syncedDrive ? `仅 Drive 副本已核验并落盘至 ${opts.driveOutputDir}（请以 Drive 副本为准）` : '请前往工坊查看结果';
  ctx.events.emit({ type: 'notification', level: 'success', title: ctrl.gracefulStopRequested ? `优雅早停完成：${run.title}` : `训练完成：${run.title}`, body: notifyBody });
}
