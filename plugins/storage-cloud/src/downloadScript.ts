import crypto from 'node:crypto';
import path from 'node:path';
import {
  DEFAULT_DOWNLOAD_CONCURRENCY, MAX_DOWNLOAD_CONCURRENCY, MIN_DOWNLOAD_CONCURRENCY,
  type RemoteDownloadScriptResult, type ResolvedSourcePlan, type SourceCredentials,
} from './types.js';
import { PYTHON_DOWNLOADER_LINES } from './pythonDownloader.js';
import {
  DEFAULT_REMOTE_CACHE_DIR, computeModelCacheKey, deriveCacheDisplayName,
  normalizeModelCacheKeyInput, validateRemoteCacheDir,
} from './cacheIndex.js';
import { SourceValidationError } from './urlGuard.js';

export { DEFAULT_REMOTE_CACHE_DIR, validateRemoteCacheDir } from './cacheIndex.js';

const SAFE_UNIX_DIR_RE = /^\/[A-Za-z0-9._@+/-]+$/;
const SAFE_TASK_ID_RE = /^[A-Za-z0-9_-]{4,48}$/;
const UNSAFE_CRED_RE = /[\r\n\0]/;

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function validateCredentialValue(raw: string | undefined, label: string): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return null;
  if (UNSAFE_CRED_RE.test(trimmed)) throw new SourceValidationError(`${label} 包含非法控制字符`);
  return trimmed;
}

export function clampConcurrency(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_DOWNLOAD_CONCURRENCY;
  return Math.min(MAX_DOWNLOAD_CONCURRENCY, Math.max(MIN_DOWNLOAD_CONCURRENCY, Math.floor(value)));
}

export function validateRemoteTargetDir(remoteTargetDir: string): string {
  const trimmed = remoteTargetDir.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === '/' || !SAFE_UNIX_DIR_RE.test(trimmed)) {
    throw new SourceValidationError('云端目标目录必须为合法的绝对路径（如 /content/models）');
  }
  if (trimmed.split('/').some((seg) => seg === '..' || seg === '.' || seg.includes('..'))) {
    throw new SourceValidationError('云端目标目录禁止包含路径穿越片段');
  }
  const normalized = path.posix.normalize(trimmed).replace(/\/+$/, '');
  if (!normalized || normalized === '/') {
    throw new SourceValidationError('云端目标目录必须为合法的绝对路径（如 /content/models）');
  }
  return normalized;
}

export function normalizeTaskTargetPath(targetDir: string, targetRelPath: string): string {
  const trimmed = targetRelPath.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes('\\') || UNSAFE_CRED_RE.test(trimmed)) {
    throw new SourceValidationError('下载任务目标相对路径非法');
  }
  if (trimmed.split('/').some((seg) => seg === '..' || seg.includes('..'))) {
    throw new SourceValidationError('下载任务目标相对路径禁止包含路径穿越片段');
  }
  const normalized = path.posix.normalize(path.posix.join(targetDir, trimmed)).replace(/\/+$/, '');
  if (normalized === targetDir || !normalized.startsWith(`${targetDir}/`) || !SAFE_UNIX_DIR_RE.test(normalized)) {
    throw new SourceValidationError('下载任务目标路径非法或超出目标目录边界');
  }
  return normalized;
}

function buildPlanContentKey(plan: ResolvedSourcePlan): string {
  const isRepoSource = plan.sourceType === 'huggingface' || plan.sourceType === 'modelscope';
  return JSON.stringify([
    plan.sourceType,
    plan.downloadMode,
    plan.authKind,
    plan.downloadMode === 'repo' ? '' : (plan.downloadUrl ?? ''),
    plan.hfEndpoint ?? '',
    plan.hfRepoId ?? '',
    plan.msRepoId ?? '',
    isRepoSource ? (plan.asset.revision?.trim() || 'main') : '',
    isRepoSource && plan.downloadMode === 'file' ? (plan.asset.filename?.trim() ?? '') : '',
    plan.asset.sha256?.trim().toLowerCase() ?? '',
  ]);
}

export interface ResolvedBatchTargetEntry {
  plan: ResolvedSourcePlan;
  finalPath: string;
  roles: string[];
  approxBytes: number;
}

export interface ResolvedBatchTargetsResult {
  targetDir: string;
  entries: ResolvedBatchTargetEntry[];
  resolvedPaths: Record<string, string>;
}

export function resolveBatchDownloadTargets(
  plans: readonly ResolvedSourcePlan[],
  remoteTargetDir: string,
): ResolvedBatchTargetsResult {
  const targetDir = validateRemoteTargetDir(remoteTargetDir);
  const entriesByPath = new Map<string, ResolvedBatchTargetEntry & { contentKey: string }>();
  const entries: ResolvedBatchTargetEntry[] = [];
  const resolvedPaths: Record<string, string> = {};

  for (const plan of plans) {
    const finalPath = normalizeTaskTargetPath(targetDir, plan.targetRelPath);
    const contentKey = buildPlanContentKey(plan);
    const existing = entriesByPath.get(finalPath);
    if (existing) {
      if (existing.contentKey !== contentKey) {
        throw new SourceValidationError(
          `下载批次存在目标路径冲突：多个任务指向同一规范化路径「${finalPath}」但来源或校验值不同（${existing.roles[0]} 与 ${plan.asset.role}），已拒绝整批下载并保留原有对象`,
        );
      }
      if (!existing.roles.includes(plan.asset.role)) {
        existing.roles.push(plan.asset.role);
      }
      existing.approxBytes = Math.max(existing.approxBytes, plan.asset.approxBytes ?? 0);
      resolvedPaths[plan.asset.role] = finalPath;
      continue;
    }
    const entry = {
      plan,
      finalPath,
      roles: [plan.asset.role],
      approxBytes: plan.asset.approxBytes ?? 0,
      contentKey,
    };
    entriesByPath.set(finalPath, entry);
    entries.push(entry);
    resolvedPaths[plan.asset.role] = finalPath;
  }

  for (const finalPath of entriesByPath.keys()) {
    let cur = path.posix.dirname(finalPath);
    while (cur && cur !== targetDir && cur !== '/' && cur.startsWith(`${targetDir}/`)) {
      if (entriesByPath.has(cur)) {
        throw new SourceValidationError(
          `下载批次存在目录/文件父子路径冲突：「${cur}」与「${finalPath}」存在嵌套覆盖风险，已拒绝整批下载并保留原有对象`,
        );
      }
      cur = path.posix.dirname(cur);
    }
  }

  return { targetDir, entries, resolvedPaths };
}

export function buildIsolatedSecretsPayload(
  plans: readonly ResolvedSourcePlan[],
  creds: SourceCredentials = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  if (plans.some((p) => p.asset.requiresAuth === true && p.authKind === 'hf')) {
    const tok = validateCredentialValue(creds.hfToken, 'HF_TOKEN');
    if (tok) out.HF_TOKEN = tok;
  }
  if (plans.some((p) => p.asset.requiresAuth === true && p.authKind === 'modelscope')) {
    const tok = validateCredentialValue(creds.modelscopeToken, 'MODELSCOPE_TOKEN');
    if (tok) out.MODELSCOPE_TOKEN = tok;
  }
  if (plans.some((p) => p.asset.requiresAuth === true && p.authKind === 'civitai')) {
    const tok = validateCredentialValue(creds.civitaiToken, 'CIVITAI_TOKEN');
    if (tok) out.CIVITAI_TOKEN = tok;
  }
  return out;
}

export function buildCleanupScript(paths: readonly string[]): string {
  const safe = paths.filter((p) => p && SAFE_UNIX_DIR_RE.test(p) && !p.includes('..'));
  if (safe.length === 0) return 'true\n';
  return `rm -rf ${safe.map(shellSingleQuote).join(' ')}\n`;
}

export function buildRemoteDownloadScript(params: {
  taskId: string;
  plans: ResolvedSourcePlan[];
  remoteTargetDir: string;
  concurrency?: number;
  maxMBps?: number;
  credentials?: SourceCredentials;
  remoteCacheEnabled?: boolean;
  remoteCacheDir?: string;
  remoteCacheWriteBack?: boolean;
  forceRefresh?:boolean;
}): RemoteDownloadScriptResult {
  const taskId = SAFE_TASK_ID_RE.test(params.taskId)
    ? params.taskId
    : crypto.randomBytes(8).toString('hex');
  const batch = resolveBatchDownloadTargets(params.plans, params.remoteTargetDir);
  const { targetDir, resolvedPaths } = batch;
  const concurrency = clampConcurrency(params.concurrency);
  const remoteCacheEnabled = Boolean(params.remoteCacheEnabled);
  const remoteCacheWriteBack = remoteCacheEnabled && Boolean(params.remoteCacheWriteBack);
  const rawCacheDir = params.remoteCacheDir?.trim();
  const remoteCacheDir = remoteCacheEnabled && rawCacheDir ? validateRemoteCacheDir(rawCacheDir) : DEFAULT_REMOTE_CACHE_DIR;
  if (remoteCacheEnabled && (targetDir === remoteCacheDir || targetDir.startsWith(`${remoteCacheDir}/`) || remoteCacheDir.startsWith(`${targetDir}/`))) {
    throw new SourceValidationError('云端目标目录与持久化缓存目录存在嵌套或重叠冲突，已拒绝整批下载');
  }
  const secretFilePath = `/tmp/.stelaxis_dl_secrets_${taskId}`;
  const ariaConfPath = `/tmp/.stelaxis_dl_aria_${taskId}.conf`;
  const partPaths: string[] = [];

  const finalPathSet = new Set(batch.entries.map((entry) => entry.finalPath));
  const tasks = batch.entries.map((entry, idx) => {
    const { plan, finalPath, approxBytes } = entry;
    const stageKind = plan.downloadMode === 'repo' ? 'stage' : 'part';
    const partPath = `${finalPath}.${stageKind}.${taskId}.${idx}`;
    const backupPath = `${finalPath}.bak.${taskId}.${idx}`;
    if (finalPathSet.has(partPath) || finalPathSet.has(`${partPath}.aria2`) || finalPathSet.has(backupPath)) {
      throw new SourceValidationError(
        `下载批次存在临时/备份路径与目标路径冲突（${finalPath}），已拒绝整批下载并保留原有对象`,
      );
    }
    partPaths.push(partPath);
    if (plan.downloadMode === 'file') partPaths.push(`${partPath}.aria2`);
    const normCache = normalizeModelCacheKeyInput({
      sourceType: plan.sourceType,
      repoOrUrl: plan.asset.repoOrUrl,
      revision: plan.asset.revision ?? 'main',
      filename: plan.downloadMode === 'repo' ? '' : (plan.asset.filename ?? ''),
    });
    const cacheKey = computeModelCacheKey(normCache);
    const cacheDisplayName = deriveCacheDisplayName(normCache);
    return {
      role: plan.asset.role,
      targetSubdir:plan.asset.targetSubdir,forceRefresh:params.forceRefresh===true,
      sourceType: plan.sourceType,
      downloadMode: plan.downloadMode,
      authKind: plan.authKind,
      requiresAuth: plan.asset.requiresAuth === true,
      probeUrl: plan.probeUrl,
      downloadUrl: plan.downloadMode === 'repo' ? '' : (plan.downloadUrl ?? ''),
      hfEndpoint: plan.hfEndpoint ?? '',
      hfRepoId: plan.hfRepoId ?? '',
      msRepoId: plan.msRepoId ?? '',
      revision: normCache.revision,
      filename: normCache.filename,
      repoOrUrl: normCache.repoOrUrl,
      cacheRepoOrUrl: normCache.repoOrUrl,
      cacheKey,
      cacheDisplayName,
      sourceLabel: plan.sourceLabel,
      sha256: plan.asset.sha256?.trim().toLowerCase() ?? '',
      approxBytes,
      partPath,
      finalPath,
    };
  });

  const secretCleanup = `"${secretFilePath}" "${ariaConfPath}"`;
  const partCleanup = partPaths.map((p) => `"${p}"`).join(' ');
  const trapBody = partCleanup
    ? `rm -f ${secretCleanup}; rm -rf ${partCleanup}`
    : `rm -f ${secretCleanup}`;
  const tasksB64 = Buffer.from(JSON.stringify(tasks), 'utf8').toString('base64');
  const limit=Number.isFinite(params.maxMBps)?Math.max(0,Math.min(1e5,params.maxMBps!)):0;
  const cacheEnv = `STELAXIS_DL_CACHE_ENABLED=${shellSingleQuote(remoteCacheEnabled ? '1' : '0')} STELAXIS_DL_CACHE_DIR=${shellSingleQuote(remoteCacheDir)} STELAXIS_DL_CACHE_WRITEBACK=${shellSingleQuote(remoteCacheWriteBack ? '1' : '0')}`;

  const scriptLines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `SECRET_FILE=${shellSingleQuote(secretFilePath)}`,
    `ARIA_CONF=${shellSingleQuote(ariaConfPath)}`,
    `trap '${trapBody}' EXIT INT TERM`,
    'umask 077',
    'if [ -f "$SECRET_FILE" ]; then chmod 0600 "$SECRET_FILE"; fi',
    `mkdir -p ${shellSingleQuote(targetDir)}`,
    `STELAXIS_DL_TASK_ID=${shellSingleQuote(taskId)} STELAXIS_DL_TASKS_B64=${shellSingleQuote(tasksB64)} STELAXIS_DL_PARTS_ROOT='/content/.stelaxis/parts' STELAXIS_DL_CONCURRENCY=${concurrency} STELAXIS_MAX_MBPS=${limit} STELAXIS_DL_SECRET_FILE="$SECRET_FILE" STELAXIS_DL_ARIA_CONF="$ARIA_CONF" ${cacheEnv} python3 - <<'__STELAXIS_PY_EOF__'`,
    ...PYTHON_DOWNLOADER_LINES,
    '__STELAXIS_PY_EOF__',
  ];

  return {
    taskId,
    secretFilePath,
    script: `${scriptLines.join('\n')}\n`,
    resolvedPaths,
    partPaths: [ariaConfPath, ...partPaths],
    plans: params.plans,
    concurrency,
  };
}
