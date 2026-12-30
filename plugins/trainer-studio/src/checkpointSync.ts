import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ComputeProvider, ComputeSession, PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import {
  classifyArtifactFile, classifyArtifactPath, computeFileSha256, isUnchangedResumeInput,
  normalizeArtifactRelPath, resolveResumeInputFingerprint, type WeightFingerprint,
} from './artifactPolicy.js';
import type { ActiveRunControl } from './monitor.js';

import { isSafeArtifactPathForRecord, readTrainingSecrets, redactManifestText } from './manifestRedaction.js';

export const CHECKPOINT_STAGE_DIR_NAME = '.ckpt-stage';
export const CHECKPOINT_OUTPUT_DIR_NAME = 'checkpoints';
export const REMOTE_CKPT_META_PREFIX = 'STELAXIS_CKPT_META:';

const [SHA256_HEX_RE, WIN_RESERVED_RE, UNSAFE_NAME_RE, PROBE_TIMEOUT_MS] = [
  /^[0-9a-f]{64}$/i, /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i, /[<>:"/\\|?*\x00-\x1f\x7f]/, 30_000,
];

export interface SyncedCheckpointRecord {
  runId?: string; step: number; remotePath: string; localPath: string; fileName: string;
  sha256: string; bytes: number; syncedAt: number; verified: true; remoteSignature?: string;
}
export interface CheckpointSyncDrainResult {
  drained: boolean;
  syncedCount: number; failedCount: number; dedupedCount: number; skippedStaleCount: number;
  lastSyncedCheckpoint: SyncedCheckpointRecord | null;
}
export interface CheckpointSyncQueueOptions {
  ctx: PluginContext; run: RunRecord; ctrl: ActiveRunControl; provider: ComputeProvider; session: ComputeSession;
  localOutputDir: string; resumeInputFingerprint?: WeightFingerprint | null; onVerified?: (record: SyncedCheckpointRecord) => void;
}
export interface CheckpointSyncEnqueueInput { step: number; remotePath: string; }
export type VerifyCheckpointFailureCode = 'invalid_path' | 'missing' | 'symlink' | 'empty' | 'outside_root' | 'invalid_artifact' | 'unchanged_resume_input' | 'size_mismatch' | 'sha256_mismatch' | 'io_error';
export interface VerifyCheckpointFileOptions { fileName?: string; expectedSha256?: string; expectedBytes?: number; resumeInputFingerprint?: WeightFingerprint | null; containedInDir?: string; }
export type VerifySyncedCheckpointResult = { ok: true; sha256: string; bytes: number; fileName: string; realPath: string } | { ok: false; code: VerifyCheckpointFailureCode; reason: string };
export interface CheckpointSyncQueue {
  enqueue(item: CheckpointSyncEnqueueInput): void;
  drain(timeoutMs?: number, options?: { cancelOnTimeout?: boolean }): Promise<CheckpointSyncDrainResult>;
  cancel(): void;
  getLastSynced(): SyncedCheckpointRecord | null;
  getStats(): CheckpointSyncDrainResult;
}

type SyncMetricsPatch = RunRecord['metrics'] & { lastSyncedCheckpoint: SyncedCheckpointRecord; latestCheckpointPath: string; latestCheckpoint: string };
type RemoteProbeResult = { status: 'ok'; size: number; sha256?: string; signature: string } | { status: 'missing'; reason: string } | { status: 'unavailable' };

const normCmp = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const isInsideDir = (rootReal: string, targetReal: string): boolean => { const r = path.relative(normCmp(rootReal), normCmp(targetReal)); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };
const isDirectChild = (parent: string, child: string): boolean => normCmp(path.dirname(child)) === normCmp(parent);
const safeLstat = (p: string): fs.Stats | null => { try { return fs.lstatSync(p); } catch { return null; } };
const vFail = (code: VerifyCheckpointFailureCode, reason: string): VerifySyncedCheckpointResult => ({ ok: false, code, reason });
export const isSafeCkptName = (n: string): boolean =>
  Boolean(n) && n.length <= 180 && n !== '.' && n !== '..' && !n.startsWith('.') && n === n.trim() && !n.endsWith('.')
  && !UNSAFE_NAME_RE.test(n) && !WIN_RESERVED_RE.test(n) && path.posix.basename(n) === n && path.win32.basename(n) === n;

function isSyncedCheckpointRecord(raw: unknown): raw is SyncedCheckpointRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return r.verified === true && (r.runId === undefined || (typeof r.runId === 'string' && r.runId.length > 0))
    && typeof r.step === 'number' && Number.isSafeInteger(r.step) && r.step >= 0
    && typeof r.remotePath === 'string' && r.remotePath.trim().length > 0 && typeof r.localPath === 'string' && r.localPath.trim().length > 0
    && typeof r.fileName === 'string' && isSafeCkptName(r.fileName) && typeof r.sha256 === 'string' && SHA256_HEX_RE.test(r.sha256)
    && typeof r.bytes === 'number' && Number.isSafeInteger(r.bytes) && r.bytes > 0 && typeof r.syncedAt === 'number' && Number.isFinite(r.syncedAt);
}

const safeLstatAsync = async (p: string): Promise<fs.Stats | null> => { try { return await fs.promises.lstat(p); } catch { return null; } };
const isLocalFileIntact = (rec: SyncedCheckpointRecord): boolean => { const st = safeLstat(rec.localPath); return Boolean(st && !st.isSymbolicLink() && st.isFile() && st.size === rec.bytes); };

export async function verifySyncedCheckpointFile(filePathOrRecord: string | SyncedCheckpointRecord, opts?: VerifyCheckpointFileOptions): Promise<VerifySyncedCheckpointResult> {
  const fromRec = typeof filePathOrRecord !== 'string';
  if (fromRec && !isSyncedCheckpointRecord(filePathOrRecord)) return vFail('invalid_artifact', '检查点记录非法或未标记 verified=true');
  const filePath = fromRec ? filePathOrRecord.localPath : filePathOrRecord;
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return vFail('invalid_path', '检查点本地路径非法');
  const logicalName = (opts?.fileName ?? (fromRec ? filePathOrRecord.fileName : path.basename(filePath))).trim();
  if (!isSafeCkptName(logicalName)) return vFail('invalid_path', `检查点文件名不安全：${logicalName}`);
  const expectedSha256 = opts?.expectedSha256 ?? (fromRec ? filePathOrRecord.sha256 : undefined);
  const expectedBytes = opts?.expectedBytes ?? (fromRec ? filePathOrRecord.bytes : undefined);
  try {
    const lst = await safeLstatAsync(filePath);
    if (!lst) return vFail('missing', `检查点文件不存在：${filePath}`);
    if (lst.isSymbolicLink()) return vFail('symlink', '拒绝符号链接作为检查点文件');
    if (!lst.isFile()) return vFail('invalid_path', '检查点目标不是普通文件');
    if (lst.size <= 0) return vFail('empty', '检查点文件为空（0 字节）');
    const realPath = await fs.promises.realpath(filePath);
    if (opts?.containedInDir) {
      const rl = await safeLstatAsync(opts.containedInDir);
      if (!rl || rl.isSymbolicLink() || !rl.isDirectory() || !isInsideDir(await fs.promises.realpath(opts.containedInDir), realPath)) return vFail('outside_root', '检查点真实路径越出允许目录或目录非法');
    }
    if (expectedBytes !== undefined && (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || lst.size !== expectedBytes)) return vFail('size_mismatch', `检查点字节数不匹配（期望 ${String(expectedBytes)}，实际 ${lst.size}）`);
    const cls = await classifyArtifactFile(logicalName, { fullPath: filePath });
    if (!cls.ok) return vFail('invalid_artifact', cls.reason ?? `检查点非合法模型权重（${cls.kind}）`);
    const sha256 = (await computeFileSha256(filePath)).toLowerCase();
    if (isUnchangedResumeInput({ size: lst.size, sha256 }, opts?.resumeInputFingerprint)) return vFail('unchanged_resume_input', '检测到未变更的续训输入文件，跳过检查点落盘');
    if (expectedSha256 !== undefined) {
      const exp = expectedSha256.trim().toLowerCase();
      if (!SHA256_HEX_RE.test(exp) || sha256 !== exp) return vFail('sha256_mismatch', `检查点 SHA-256 不一致（期望 ${exp.slice(0, 12)}，实际 ${sha256.slice(0, 12)}）`);
    }
    return { ok: true, sha256, bytes: lst.size, fileName: logicalName, realPath };
  } catch (err) { return vFail('io_error', `校验检查点文件失败：${err instanceof Error ? err.message : String(err)}`); }
}

const buildRemoteProbeScript = (remotePath: string): string =>
  `python3 - <<'PY'\nimport hashlib,json,os\np=${JSON.stringify(remotePath)};P=${JSON.stringify(REMOTE_CKPT_META_PREFIX)}\ntry:\n s=os.lstat(p)\n if not os.path.isfile(p) or os.path.islink(p):print(P+json.dumps({"exists":False,"reason":"not_regular_file"}))\n else:\n  h=hashlib.sha256()\n  with open(p,"rb") as f:\n   for b in iter(lambda:f.read(65536),b""):h.update(b)\n  print(P+json.dumps({"exists":True,"size":s.st_size,"mtimeNs":getattr(s,"st_mtime_ns",int(s.st_mtime*1e9)),"sha256":h.hexdigest()}))\nexcept FileNotFoundError:print(P+json.dumps({"exists":False,"reason":"missing"}))\nexcept Exception as e:print(P+json.dumps({"exists":False,"reason":str(e)}))\nPY`;

async function probeRemoteCheckpoint(provider: ComputeProvider, session: ComputeSession, remotePath: string, signal: AbortSignal): Promise<RemoteProbeResult> {
  if (typeof provider.exec !== 'function') return { status: 'unavailable' };
  let stdout = '';
  try { stdout = (await provider.exec(session, buildRemoteProbeScript(remotePath), { timeoutMs: PROBE_TIMEOUT_MS, signal })).stdout ?? ''; } catch { return { status: 'unavailable' }; }
  const line = stdout.replace(/\r/g, '').split('\n').find((l) => l.startsWith(REMOTE_CKPT_META_PREFIX));
  if (!line) return { status: 'unavailable' };
  let raw: unknown;
  try { raw = JSON.parse(line.slice(REMOTE_CKPT_META_PREFIX.length)); } catch { return { status: 'missing', reason: '远端检查点元信息 JSON 损坏' }; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { status: 'missing', reason: '远端检查点元信息格式非法' };
  const rec = raw as Record<string, unknown>;
  if (rec.exists === false) return { status: 'missing', reason: typeof rec.reason === 'string' && rec.reason ? rec.reason : '远端检查点文件不存在' };
  if (rec.exists !== true || typeof rec.size !== 'number' || !Number.isSafeInteger(rec.size) || rec.size <= 0) return { status: 'missing', reason: '远端检查点为空（0 字节）或元信息缺失' };
  let sha256: string | undefined;
  if (rec.sha256 !== undefined) {
    if (typeof rec.sha256 !== 'string' || !SHA256_HEX_RE.test(rec.sha256.trim())) return { status: 'missing', reason: '远端检查点 SHA-256 格式非法' };
    sha256 = rec.sha256.trim().toLowerCase();
  }
  const mt = typeof rec.mtimeNs === 'number' && Number.isFinite(rec.mtimeNs) ? String(rec.mtimeNs) : typeof rec.mtime === 'number' && Number.isFinite(rec.mtime) ? String(rec.mtime) : '';
  return { status: 'ok', size: rec.size, ...(sha256 ? { sha256 } : {}), signature: `${rec.size}:${mt}:${sha256 ?? ''}` };
}

function linkAbortSignals(a: AbortSignal, b: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const ac = new AbortController();
  if (a.aborted || b.aborted) { ac.abort(); return { signal: ac.signal, cleanup: () => {} }; }
  const onAbort = (): void => { ac.abort(); };
  a.addEventListener('abort', onAbort, { once: true }); b.addEventListener('abort', onAbort, { once: true });
  return { signal: ac.signal, cleanup: () => { a.removeEventListener('abort', onAbort); b.removeEventListener('abort', onAbort); } };
}

function ensureSyncDirs(localOutputDir: string): { stageDir: string; checkpointsDir: string } | null {
  if (!localOutputDir?.trim() || localOutputDir.includes('\0')) return null;
  const root = path.resolve(localOutputDir);
  fs.mkdirSync(root, { recursive: true });
  const rootLst = safeLstat(root);
  if (!rootLst || rootLst.isSymbolicLink() || !rootLst.isDirectory()) return null;
  const [realRoot, stageDir, checkpointsDir] = [fs.realpathSync(root), path.join(root, CHECKPOINT_STAGE_DIR_NAME), path.join(root, CHECKPOINT_OUTPUT_DIR_NAME)];
  fs.mkdirSync(stageDir, { recursive: true }); fs.mkdirSync(checkpointsDir, { recursive: true });
  const [stLst, ckLst] = [safeLstat(stageDir), safeLstat(checkpointsDir)];
  if (!stLst || stLst.isSymbolicLink() || !stLst.isDirectory() || !ckLst || ckLst.isSymbolicLink() || !ckLst.isDirectory()) return null;
  return isInsideDir(realRoot, fs.realpathSync(stageDir)) && isInsideDir(realRoot, fs.realpathSync(checkpointsDir)) ? { stageDir, checkpointsDir } : null;
}

function precheckRemotePath(remotePath: string, remoteOutputDir?: string): { ok: true; fileName: string } | { ok: false; reason: string } {
  if (!remotePath || remotePath.length > 1024 || remotePath.includes('\0') || /[\r\n]/.test(remotePath)) return { ok: false, reason: '远端检查点路径非法' };
  const norm = remotePath.replace(/\\/g, '/');
  if (norm.split('/').includes('..')) return { ok: false, reason: '远端检查点路径包含越界段' };
  const fileName = path.posix.basename(norm);
  if (!isSafeCkptName(fileName)) return { ok: false, reason: `检查点文件名非法：${fileName}` };
  const baseOut = remoteOutputDir?.trim().replace(/\\/g, '/').replace(/\/+$/, '') ?? '';
  if (baseOut && norm.startsWith(`${baseOut}/`)) {
    const cls = classifyArtifactPath(normalizeArtifactRelPath(norm.slice(baseOut.length + 1)));
    return cls.ok ? { ok: true, fileName } : { ok: false, reason: cls.reason ?? `非交付检查点路径：${fileName}` };
  }
  const absCls = classifyArtifactPath(norm, { isAbsoluteInput: true });
  if (!absCls.ok) return { ok: false, reason: absCls.reason ?? `非模型检查点路径：${fileName}` };
  const nameCls = classifyArtifactPath(fileName);
  return nameCls.ok ? { ok: true, fileName } : { ok: false, reason: nameCls.reason ?? `非模型检查点文件名：${fileName}` };
}

export function createCheckpointSyncQueue(opts: CheckpointSyncQueueOptions): CheckpointSyncQueue {
  const { ctx, run, ctrl, provider, session, localOutputDir } = opts;
  const initRun = (typeof ctx.runs.getRun === 'function' ? ctx.runs.getRun(run.id) : null) ?? run;
  let resumeFp: WeightFingerprint | null | undefined = opts.resumeInputFingerprint;
  const getResumeFp = async (): Promise<WeightFingerprint | null> =>
    (resumeFp ??= (await resolveResumeInputFingerprint(initRun, ctrl.resumeInputFingerprint)) ?? (await resolveResumeInputFingerprint(run, ctrl.resumeInputFingerprint)));
  const secrets = readTrainingSecrets(ctx);
  const safePath = (p: string) => isSafeArtifactPathForRecord(p, secrets);
  const initRaw = ((initRun.metrics ?? {}) as Record<string, unknown>).lastSyncedCheckpoint;
  let lastSynced: SyncedCheckpointRecord | null = isSyncedCheckpointRecord(initRaw) && safePath(initRaw.remotePath) && safePath(initRaw.localPath) && safePath(initRaw.fileName)
    && (initRaw.runId === undefined || initRaw.runId === run.id)
    ? { ...initRaw, sha256: initRaw.sha256.toLowerCase() } : null;
  const syncedByPath = new Map<string, SyncedCheckpointRecord>(lastSynced ? [[lastSynced.remotePath, lastSynced]] : []);
  const [pending, queueAbort] = [[] as CheckpointSyncEnqueueInput[], new AbortController()];
  let [cancelled, workerPromise, syncedCount, failedCount, dedupedCount, skippedStaleCount] = [false, null as Promise<void> | null, 0, 0, 0, 0];

  const isAborted = (): boolean => cancelled || Boolean(ctrl.cancelled) || Boolean(ctrl.pluginDisposing) || ctrl.abort.signal.aborted;
  const log = (level: 'info' | 'warn', msg: string): void => { if (typeof ctx.runs.appendLog === 'function') { try { ctx.runs.appendLog(run.id, level, redactManifestText(msg, secrets)); } catch { /* ignore */ } } };
  const fail = (msg: string): void => { failedCount += 1; log('warn', msg); };
  const getStats = (): CheckpointSyncDrainResult => ({
    drained: workerPromise === null && pending.length === 0,
    syncedCount, failedCount, dedupedCount, skippedStaleCount,
    lastSyncedCheckpoint: lastSynced ? { ...lastSynced } : null,
  });
  const isDup = (prev: SyncedCheckpointRecord | undefined, sha: string, step: number): boolean =>
    Boolean(prev && prev.runId === run.id && prev.sha256 === sha && step <= prev.step && isLocalFileIntact(prev));

  const processOne = async ({ step, remotePath }: CheckpointSyncEnqueueInput): Promise<void> => {
    if (isAborted()) return;
    const checked = precheckRemotePath(remotePath, ctrl.remoteOutputDir);
    if (!checked.ok) { fail(`[ckpt-sync] 拦截非法检查点：${checked.reason}`); return; }
    const { fileName } = checked;
    const prev = syncedByPath.get(remotePath);
    if (lastSynced && step < lastSynced.step) {
      if (prev && step <= prev.step) dedupedCount += 1;
      else { skippedStaleCount += 1; log('info', `[ckpt-sync] 跳过乱序旧检查点（step ${step} < 已同步 step ${lastSynced.step}）：${fileName}`); }
      return;
    }
    const linked = linkAbortSignals(ctrl.abort.signal, queueAbort.signal);
    let partPath = '';
    try {
      const probe = await probeRemoteCheckpoint(provider, session, remotePath, linked.signal);
      if (isAborted()) return;
      if (probe.status === 'missing') { fail(`[ckpt-sync] 远端检查点不可用（${fileName}）：${probe.reason}`); return; }
      const meta = probe.status === 'ok' ? probe : null;
      const curResumeFp = await getResumeFp();
      if (meta?.sha256 && curResumeFp && isUnchangedResumeInput({ size: meta.size, sha256: meta.sha256 }, curResumeFp)) { fail(`[ckpt-sync] 跳过未变更续训输入检查点：${fileName}`); return; }
      if (meta?.sha256 && isDup(prev, meta.sha256, step)) { dedupedCount += 1; return; }
      if (typeof provider.downloadFile !== 'function') { fail('[ckpt-sync] 当前算力提供器不支持单文件下载'); return; }
      const dirs = ensureSyncDirs(localOutputDir);
      if (!dirs) { fail(`[ckpt-sync] 本机检查点暂存或目标目录校验失败：${localOutputDir}`); return; }
      const localPath = path.resolve(dirs.checkpointsDir, fileName);
      const tgt = await safeLstatAsync(localPath);
      if (!safePath(localPath) || !isDirectChild(dirs.checkpointsDir, localPath) || (tgt && (tgt.isSymbolicLink() || tgt.isDirectory()))) { fail(`[ckpt-sync] 检查点目标路径非法或越界：${localPath}`); return; }
      const safeStem = fileName.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 64) || 'ckpt';
      partPath = path.resolve(dirs.stageDir, `${safeStem}-${crypto.randomBytes(6).toString('hex')}.part`);
      await provider.downloadFile(session, remotePath, partPath, { signal: linked.signal });
      if (isAborted()) { if (!cancelled && !ctrl.pluginDisposing) fail(`[ckpt-sync] 检查点同步中止（${fileName}）`); return; }

      const ver = await verifySyncedCheckpointFile(partPath, { fileName, expectedSha256: meta?.sha256, expectedBytes: meta?.size, resumeInputFingerprint: curResumeFp, containedInDir: dirs.stageDir });
      if (!ver.ok) { fail(`[ckpt-sync] 检查点校验未通过（${fileName}，${ver.code}）：${ver.reason}`); return; }
      if (isAborted()) return;
      if (isDup(prev, ver.sha256, step)) { dedupedCount += 1; return; }
      if (lastSynced && step < lastSynced.step) { skippedStaleCount += 1; return; }
      const preTgt = await safeLstatAsync(localPath);
      if (preTgt && (preTgt.isSymbolicLink() || preTgt.isDirectory())) { fail(`[ckpt-sync] 落盘前检测到非法目标：${localPath}`); return; }

      await fs.promises.rename(partPath, localPath); partPath = '';
      const record: SyncedCheckpointRecord = { runId: run.id, step, remotePath, localPath, fileName, sha256: ver.sha256, bytes: ver.bytes, syncedAt: Date.now(), verified: true, ...(meta?.signature ? { remoteSignature: meta.signature } : {}) };
      syncedByPath.set(remotePath, record); lastSynced = record; syncedCount += 1;
      const patch: SyncMetricsPatch = { lastSyncedCheckpoint: { ...record }, latestCheckpointPath: record.localPath, latestCheckpoint: record.fileName };
      ctx.runs.updateRun(run.id, { metrics: patch });
      log('info', `[ckpt-sync] 检查点已校验落盘（step ${record.step}，${record.fileName}，${record.bytes} B，sha256=${record.sha256.slice(0, 12)}）`);
      ctx.events.emit({ type: 'train.checkpoint.saved', runId: run.id, step: record.step, remotePath: record.remotePath, syncedLocalPath: record.localPath });
      if (opts.onVerified) { try { opts.onVerified({ ...record }); } catch { /* ignore */ } }
    } catch (err) {
      if (!cancelled && !ctrl.pluginDisposing) fail(`[ckpt-sync] 检查点同步失败（${fileName}）：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      linked.cleanup();
      if (partPath) { try { fs.rmSync(partPath, { force: true }); } catch { /* ignore */ } }
    }
  };

  const runWorker = async (): Promise<void> => {
    try { while (pending.length > 0) { if (isAborted()) { pending.length = 0; break; } const next = pending.shift(); if (next) await processOne(next); } }
    finally { workerPromise = null; if (pending.length > 0 && !isAborted()) workerPromise = runWorker(); }
  };

  const cancel = (): void => {
    cancelled = true;
    pending.length = 0;
    queueAbort.abort();
  };

  return {
    enqueue(item: CheckpointSyncEnqueueInput): void {
      if (isAborted()) return;
      const remotePath = typeof item?.remotePath === 'string' ? item.remotePath.trim() : '';
      if (!remotePath) { failedCount += 1; return; }
      if (!safePath(remotePath)) { fail('[ckpt-sync] 检查点路径含敏感信息，已跳过'); return; }
      pending.push({ step: typeof item.step === 'number' && Number.isFinite(item.step) && item.step >= 0 ? Math.floor(item.step) : 0, remotePath });
      if (!workerPromise) workerPromise = runWorker();
    },
    async drain(timeoutMs, options): Promise<CheckpointSyncDrainResult> {
      if (!workerPromise) return getStats();
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const deadline = new Promise<boolean>((resolve) => {
            timer = setTimeout(() => {
              if (options?.cancelOnTimeout) cancel();
              resolve(true);
            }, timeoutMs);
          });
          const timedOut = await Promise.race([workerPromise.then(() => false), deadline]);
          const stats = getStats();
          return { ...stats, drained: !timedOut && stats.drained };
        } finally { if (timer !== undefined) clearTimeout(timer); }
      }
      while (workerPromise) await workerPromise;
      return getStats();
    },
    cancel,
    getLastSynced: (): SyncedCheckpointRecord | null => (lastSynced ? { ...lastSynced } : null),
    getStats,
  };
}
