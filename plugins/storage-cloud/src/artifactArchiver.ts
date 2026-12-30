import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ArchiveArtifactDestination, ArchiveArtifactRequest, ArchiveArtifactResult, ScopedLogger } from '@stelaxis/plugin-sdk';
import {
  ARCHIVE_MANIFEST_FILENAME, ARCHIVE_WEIGHT_EXTENSIONS, CTRL_RE, MAX_SCAN_DEPTH, STAGE_PREFIX,
  TargetArchiveError, errMsg, isCountedWeightName, isPathWithin, lstatOrNull, matchWeightExt,
  normCompare, rmSafe, sha256File, verifyExistingArchiveDir,
  type ArchiveFailureCode, type ArchiveManifest, type ArchiveManifestFile, type ArchiveTargetFailure,
  type ArchiveTargetKind, type ScannedFile, type ScannedSource,
} from './archiveManifest.js';

export { ARCHIVE_MANIFEST_FILENAME, ARCHIVE_WEIGHT_EXTENSIONS };
export type { ArchiveFailureCode, ArchiveManifest, ArchiveManifestFile, ArchiveTargetFailure, ArchiveTargetKind };

const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export interface ArchiveArtifactDetailedResult extends ArchiveArtifactResult {
  ok: boolean; destinations: ArchiveArtifactDestination[]; failures: ArchiveTargetFailure[];
  safeJobName?: string; fileCount: number; weightCount: number; totalBytes: number;
  skippedTargets: ArchiveTargetKind[]; error?: string;
}
export interface ArchiveArtifactOptions {
  cloudArchiveRootDir?: string; defaultComfyLoraDir?: string; useDefaultComfyLoraDir?: boolean;
  logger?: Pick<ScopedLogger, 'info' | 'warn' | 'error'>;
}

interface PlannedTarget { target: ArchiveTargetKind; baseDir: string; subSegments: string[]; createBase: boolean; finalDir: string; }

const pathsOverlap = (a: string, b: string): boolean => {
  const na = normCompare(a), nb = normCompare(b);
  return na === nb || isPathWithin(na, nb) || isPathWithin(nb, na);
};
async function withStageDir<T>(parentDir: string, fn: (stageDir: string) => Promise<T>): Promise<T> {
  const stageDir = path.join(parentDir, `${STAGE_PREFIX}${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try { await fs.promises.mkdir(stageDir); return await fn(stageDir); } finally { await rmSafe(stageDir); }
}

function validateAbsDirPath(raw: string, label: string): string {
  if (typeof raw !== 'string') throw new TargetArchiveError('invalid_target', `${label}必须为字符串`);
  const t = raw.trim();
  if (!t || CTRL_RE.test(t)) throw new TargetArchiveError('invalid_target', `${label}为空或包含非法控制字符`);
  if (!path.isAbsolute(t)) throw new TargetArchiveError('invalid_target', `${label}必须为绝对路径`);
  if (t.split(/[\\/]/).includes('..')) throw new TargetArchiveError('invalid_target', `${label}禁止包含路径穿越段 ".."`);
  return path.resolve(t);
}

export function sanitizeJobName(jobName: string, runId?: string): string {
  const raw = typeof jobName === 'string' ? jobName : '', trimmed = raw.trim();
  const seed = trimmed || (typeof runId === 'string' && runId.trim() ? runId.trim() : 'job');
  const shortHash = crypto.createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 8);
  const cleaned = trimmed
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '-').replace(/\.{2,}/g, '-')
    .replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]+/g, '-').replace(/-+/g, '-').replace(/^[._-]+|[._-]+$/g, '');
  const truncated = cleaned.slice(0, 52).replace(/[._-]+$/g, '');
  if (!truncated || truncated === '.' || truncated === '..') return `job-${shortHash}`;
  if (WIN_RESERVED_RE.test(truncated)) return `job-${truncated.toLowerCase()}-${shortHash}`;
  return truncated !== trimmed || CTRL_RE.test(raw) ? `${truncated}-${shortHash}` : truncated;
}

export function sanitizeCloudSubdir(subdir: string): string {
  if (typeof subdir !== 'string') throw new TargetArchiveError('invalid_target', '云盘子目录必须为字符串');
  const raw = subdir.trim();
  if (!raw || CTRL_RE.test(raw)) throw new TargetArchiveError('invalid_target', '云盘子目录为空或包含非法控制字符');
  if (raw.startsWith('/') || raw.startsWith('\\') || /^[a-zA-Z]:/.test(raw)) {
    throw new TargetArchiveError('invalid_target', '云盘子目录必须为相对路径，禁止绝对路径或盘符');
  }
  const trimmedEnd = raw.replace(/[\\/]+$/, '');
  if (!trimmedEnd) throw new TargetArchiveError('invalid_target', '云盘子目录不能为空');
  const segs: string[] = [];
  for (const seg of trimmedEnd.split(/[\\/]/)) {
    if (!seg || seg === '.' || seg === '..') throw new TargetArchiveError('invalid_target', `云盘子目录包含非法路径段（${seg || '空段'}），拒绝路径穿越`);
    if (/[<>:"|?*]/.test(seg) || WIN_RESERVED_RE.test(seg) || seg.startsWith(STAGE_PREFIX)) throw new TargetArchiveError('invalid_target', `云盘子目录包含非法字符或保留名（${seg}）`);
    segs.push(seg);
  }
  return segs.join('/');
}

async function scanSourceArtifacts(rawSrcDir: string): Promise<ScannedSource> {
  const srcAbs = validateAbsDirPath(rawSrcDir, '源产物目录');
  const rootStat = await lstatOrNull(srcAbs);
  if (!rootStat) throw new Error(`源产物目录不存在：${srcAbs}`);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('源产物路径必须为常规目录（禁止符号链接）');
  const srcReal = await fs.promises.realpath(srcAbs), files: ScannedFile[] = [];
  let weightCount = 0, totalBytes = 0;

  const walk = async (curDir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_SCAN_DEPTH) throw new Error('源产物目录层级过深，已拒绝归档');
    const entries = (await fs.promises.readdir(curDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (!ent.name || ent.name === '.' || ent.name === '..' || /[\\/\x00]/.test(ent.name)) throw new Error(`源产物包含非法文件名：${ent.name}`);
      if (ent.name === ARCHIVE_MANIFEST_FILENAME || ent.name.startsWith(STAGE_PREFIX)) throw new Error(`源产物包含保留归档文件名：${ent.name}`);
      const abs = path.join(curDir, ent.name), rel = prefix ? `${prefix}/${ent.name}` : ent.name, st = await fs.promises.lstat(abs);
      if (st.isSymbolicLink() || !isPathWithin(srcReal, await fs.promises.realpath(abs))) throw new Error(`源产物包含符号链接或路径越界（${rel}），已拒绝归档`);
      if (st.isDirectory()) { await walk(abs, rel, depth + 1); continue; }
      if (!st.isFile()) throw new Error(`源产物包含非常规文件系统对象（${rel}），已拒绝归档`);
      if (matchWeightExt(ent.name) && st.size <= 0) throw new Error(`源产物包含 0 字节模型权重文件（${rel}），拒绝发布空产物`);
      const sha256 = await sha256File(abs), st2 = await fs.promises.lstat(abs);
      if (st2.isSymbolicLink() || !st2.isFile() || st2.size !== st.size) throw new Error(`源产物校验期间发生变化（${rel}），已中止归档`);
      if (isCountedWeightName(ent.name)) weightCount += 1;
      totalBytes += st.size;
      files.push({ relPath: rel, absPath: abs, bytes: st.size, sha256 });
    }
  };
  await walk(srcAbs, '', 0);
  if (files.length === 0 || weightCount === 0 || totalBytes <= 0) {
    throw new Error('源产物目录为空或缺少有效非空模型权重文件（如 .safetensors/.ckpt/.pt/.pth/.bin/.gguf），已拒绝归档');
  }
  return { srcAbs, srcReal, files, weightCount, totalBytes };
}

async function resolveSafeParentDir(baseDir: string, subSegments: readonly string[], createBase: boolean, createMissing: boolean): Promise<string | null> {
  const baseStat = await lstatOrNull(baseDir);
  if (baseStat) {
    if (baseStat.isSymbolicLink()) throw new TargetArchiveError('invalid_target', '目标根目录不能为符号链接');
    if (!baseStat.isDirectory()) throw new TargetArchiveError('io_error', '目标根路径已存在非目录文件，已保留原文件');
  } else {
    if (!createBase) throw new TargetArchiveError('unconfigured', '云盘归档根目录不存在或未挂载（绝不自动挂载）');
    for (let cur = path.dirname(baseDir); cur && cur !== path.dirname(cur); cur = path.dirname(cur)) {
      const st = await lstatOrNull(cur);
      if (st) { if (!st.isDirectory()) throw new TargetArchiveError('io_error', `目标父路径已存在非目录文件：${cur}`); break; }
    }
    if (!createMissing) return null;
    await fs.promises.mkdir(baseDir, { recursive: true });
  }
  const baseReal = await fs.promises.realpath(baseDir);
  let dir = baseDir;
  for (const seg of subSegments) {
    dir = path.join(dir, seg);
    const st = await lstatOrNull(dir);
    if (!st) {
      if (!createMissing) return null;
      await fs.promises.mkdir(dir);
    } else if (st.isSymbolicLink()) throw new TargetArchiveError('invalid_target', `目标路径段为符号链接：${seg}`);
    else if (!st.isDirectory()) throw new TargetArchiveError('io_error', `目标路径段已存在非目录文件：${seg}`);
    if (!isPathWithin(baseReal, await fs.promises.realpath(dir))) throw new TargetArchiveError('invalid_target', '目标路径解析越界，已拒绝归档');
  }
  return dir;
}

async function copyAndVerify(srcPath: string, dstPath: string, bytes: number, sha256: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(dstPath), { recursive: true });
  await fs.promises.copyFile(srcPath, dstPath, fs.constants.COPYFILE_EXCL);
  const st = await fs.promises.lstat(dstPath);
  if (st.isSymbolicLink() || !st.isFile() || st.size !== bytes) throw new TargetArchiveError('verify_failed', `暂存文件字节校验失败：${path.basename(dstPath)}`);
  if ((await sha256File(dstPath)) !== sha256) throw new TargetArchiveError('verify_failed', `暂存文件 SHA-256 校验失败：${path.basename(dstPath)}`);
}

async function inspectPlannedTarget(
  plan: PlannedTarget, normalizedRunId: string, rawJobName: string, safeJobName: string, src: ScannedSource,
): Promise<'needs_write' | 'idempotent'> {
  const parentDir = await resolveSafeParentDir(plan.baseDir, plan.subSegments, plan.createBase, false);
  if (!parentDir) return 'needs_write';
  const parentReal = await fs.promises.realpath(parentDir), finalDir = path.join(parentDir, safeJobName);
  if (!isPathWithin(parentReal, path.join(parentReal, safeJobName))) throw new TargetArchiveError('invalid_target', '隔离任务目录路径越界');
  if (!(await lstatOrNull(finalDir))) return 'needs_write';
  await verifyExistingArchiveDir({
    finalDir, parentReal, expectedRunId: normalizedRunId, expectedJobName: rawJobName,
    expectedSafeJobName: safeJobName, expectedTarget: plan.target, src,
  });
  return 'idempotent';
}

async function writeNewTarget(
  plan: PlannedTarget, normalizedRunId: string, rawJobName: string, safeJobName: string, src: ScannedSource,
): Promise<{ idempotent: boolean; finalDir: string }> {
  const parentDir = (await resolveSafeParentDir(plan.baseDir, plan.subSegments, plan.createBase, true))!;
  const parentReal = await fs.promises.realpath(parentDir), finalDir = path.join(parentDir, safeJobName);
  if (!isPathWithin(parentReal, path.join(parentReal, safeJobName))) throw new TargetArchiveError('invalid_target', '隔离任务目录路径越界');
  if (await lstatOrNull(finalDir)) {
    await verifyExistingArchiveDir({
      finalDir, parentReal, expectedRunId: normalizedRunId, expectedJobName: rawJobName,
      expectedSafeJobName: safeJobName, expectedTarget: plan.target, src,
    });
    return { idempotent: true, finalDir };
  }
  const manifest: ArchiveManifest = {
    version: 1, runId: normalizedRunId, jobName: rawJobName, safeJobName, target: plan.target,
    archivedAt: Date.now(), fileCount: src.files.length, weightCount: src.weightCount, totalBytes: src.totalBytes,
    files: src.files.map(({ relPath, bytes, sha256 }) => ({ relPath, bytes, sha256 })),
  };
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  return withStageDir(parentDir, async (stageDir) => {
    for (const f of src.files) await copyAndVerify(f.absPath, path.join(stageDir, ...f.relPath.split('/')), f.bytes, f.sha256);
    await fs.promises.writeFile(path.join(stageDir, ARCHIVE_MANIFEST_FILENAME), manifestJson, 'utf8');
    if (await lstatOrNull(finalDir)) throw new TargetArchiveError('conflict_preserved', '目标目录并发冲突，已保留原目录');
    try { await fs.promises.rename(stageDir, finalDir); } catch (err) {
      if (await lstatOrNull(finalDir)) throw new TargetArchiveError('conflict_preserved', '目标目录并发冲突，已保留原目录');
      throw err;
    }
    return { idempotent: false, finalDir };
  });
}

export async function archiveArtifacts(req: ArchiveArtifactRequest, opts: ArchiveArtifactOptions = {}): Promise<ArchiveArtifactDetailedResult> {
  const normalizedRunId = typeof req?.runId === 'string' ? req.runId.trim() : '';
  if (!normalizedRunId || CTRL_RE.test(normalizedRunId)) {
    return { ok: false, destinations: [], failures: [], fileCount: 0, weightCount: 0, totalBytes: 0, skippedTargets: [], error: '任务 runId 不能为空或包含非法控制字符' };
  }
  let src: ScannedSource;
  try { src = await scanSourceArtifacts(req?.localArtifactDir ?? ''); } catch (err) {
    return { ok: false, destinations: [], failures: [], fileCount: 0, weightCount: 0, totalBytes: 0, skippedTargets: [], error: errMsg(err) };
  }
  const rawJobName = typeof req.jobName === 'string' ? req.jobName : '';
  const safeJobName = sanitizeJobName(rawJobName, normalizedRunId), targets = req.targets ?? {};
  const useComfy = targets.comfyLoraDir !== undefined || (opts.useDefaultComfyLoraDir === true && Boolean(opts.defaultComfyLoraDir?.trim()));
  const declared = (targets.localOutputDir !== undefined ? 1 : 0) + (useComfy ? 1 : 0) + (targets.cloudDriveSubdir !== undefined ? 1 : 0);
  if (declared === 0) {
    return { ok: false, destinations: [], failures: [], safeJobName, fileCount: src.files.length, weightCount: src.weightCount, totalBytes: src.totalBytes, skippedTargets: [], error: '至少需要声明 1 个归档目标（localOutputDir / comfyLoraDir / cloudDriveSubdir）' };
  }
  const plans: PlannedTarget[] = [], failures: ArchiveTargetFailure[] = [];
  const addPlan = (target: ArchiveTargetKind, build: () => PlannedTarget): void => {
    try {
      const p = build();
      if (pathsOverlap(src.srcAbs, p.finalDir) || pathsOverlap(src.srcReal, p.finalDir)) throw new TargetArchiveError('invalid_target', '目标归档目录与源产物目录重叠，已拒绝归档');
      if (plans.some((o) => pathsOverlap(o.finalDir, p.finalDir))) throw new TargetArchiveError('invalid_target', '多个归档目标路径存在重叠冲突，已拒绝归档');
      plans.push(p);
    } catch (err) { failures.push({ target, code: err instanceof TargetArchiveError ? err.code : 'io_error', error: errMsg(err) }); }
  };
  if (targets.localOutputDir !== undefined) {
    addPlan('localOutputDir', () => { const b = validateAbsDirPath(targets.localOutputDir ?? '', '本机输出目录'); return { target: 'localOutputDir', baseDir: b, subSegments: [], createBase: true, finalDir: path.join(b, safeJobName) }; });
  }
  if (useComfy) {
    addPlan('comfyLoraDir', () => { const b = validateAbsDirPath(targets.comfyLoraDir !== undefined ? targets.comfyLoraDir : (opts.defaultComfyLoraDir ?? ''), 'ComfyUI LoRA 目录'); return { target: 'comfyLoraDir', baseDir: b, subSegments: ['stelaxis'], createBase: true, finalDir: path.join(b, 'stelaxis', safeJobName) }; });
  }
  if (targets.cloudDriveSubdir !== undefined) {
    addPlan('cloudDriveSubdir', () => {
      const sub = sanitizeCloudSubdir(targets.cloudDriveSubdir ?? ''), rawRoot = opts.cloudArchiveRootDir?.trim() ?? '';
      if (!rawRoot) throw new TargetArchiveError('unconfigured', '云盘归档根目录未配置，已拒绝归档（绝不自动挂载）');
      const b = validateAbsDirPath(rawRoot, '云盘归档根目录'), subSegments = sub.split('/');
      return { target: 'cloudDriveSubdir', baseDir: b, subSegments, createBase: false, finalDir: path.join(b, ...subSegments, safeJobName) };
    });
  }
  const inspected: { plan: PlannedTarget; state: 'needs_write' | 'idempotent' }[] = [];
  let hasConflict = false;
  for (const plan of plans) {
    try { inspected.push({ plan, state: await inspectPlannedTarget(plan, normalizedRunId, rawJobName, safeJobName, src) }); } catch (err) {
      const code: ArchiveFailureCode = err instanceof TargetArchiveError ? err.code : 'io_error', msg = errMsg(err);
      if (code === 'conflict_preserved') hasConflict = true;
      opts.logger?.warn('产物归档目标失败', { target: plan.target, code, error: msg });
      failures.push({ target: plan.target, path: plan.finalDir, code, error: msg });
    }
  }
  const destinations: ArchiveArtifactDestination[] = [], skippedTargets: ArchiveTargetKind[] = [];
  for (const item of inspected) {
    if (item.state === 'idempotent') { destinations.push({ target: item.plan.target, path: item.plan.finalDir }); skippedTargets.push(item.plan.target); continue; }
    if (hasConflict) continue;
    try {
      const res = await writeNewTarget(item.plan, normalizedRunId, rawJobName, safeJobName, src);
      destinations.push({ target: item.plan.target, path: res.finalDir });
      if (res.idempotent) skippedTargets.push(item.plan.target);
    } catch (err) {
      const code: ArchiveFailureCode = err instanceof TargetArchiveError ? err.code : 'io_error', msg = errMsg(err);
      opts.logger?.warn('产物归档目标失败', { target: item.plan.target, code, error: msg });
      failures.push({ target: item.plan.target, path: item.plan.finalDir, code, error: msg });
    }
  }
  const ok = failures.length === 0 && destinations.length === declared;
  const error = ok ? undefined : `产物归档未全部完成（成功 ${destinations.length}/${declared}）：${failures.map((f) => `${f.target}: ${f.error}`).join('；')}`;
  return { ok, destinations, failures, safeJobName, fileCount: src.files.length, weightCount: src.weightCount, totalBytes: src.totalBytes, skippedTargets, error };
}
