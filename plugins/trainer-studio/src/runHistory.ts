import fs from 'node:fs';
import path from 'node:path';
import { VALID_GPU_TIERS, type GpuTier, type LossHistoryPoint, type ModelProfile, type PluginContext, type RunRecord, type RunStatus } from '@nova/plugin-sdk';
import { classifyArtifactPath, INTERNAL_RESUME_FINGERPRINT_KEY, isExcludedArtifactDirName, isUnchangedResumeInput, parseWeightStep, resolveResumeInputFingerprint, type WeightFingerprint } from './artifactPolicy.js';
import { resolveEngineProfile } from './datasetHealth.js';
import { DTYPE_SET, parseSeedInput } from './fieldGuards.js';
const [EPOCH_IN_NAME_RE, FORBIDDEN_KEYS, GPU_SET, MAX_SCAN_DEPTH] = [/(?:^|[_.-])(?:epoch|epochs)[_.-]?0*(\d+)(?=$|[_.-])/gi, new Set<string>(['__proto__', 'constructor', 'prototype']), new Set<string>(VALID_GPU_TIERS), 6];
const NO_OWNED_DIR_REASON = '该历史任务未记录专属产物目录或归属不明，禁止自动续训';
const SHARED_DIR_CONFLICT_REASON = '检测到多个历史任务共用同一产物目录且归属不明，已禁止自动续训以防串权重';
const NO_VALID_WEIGHT_LIST_REASON = '本地产物目录中未找到有效的非空权重文件';
const NO_VALID_WEIGHT_RESUME_REASON = '未在本地产物目录中找到有效的非空权重文件（.safetensors / .ckpt / .pt），无法续训';
const CORRUPT_WEIGHT_REASON = '本地产物目录中的模型文件已截断或损坏，无法自动续训';
const EXCLUDED_ONLY_SUFFIX = '（已排除优化器/训练状态或未变更续训输入）';

export interface LocalCheckpointInfo { path: string; fileName: string; sizeBytes: number; mtimeMs: number; step?: number; }
export interface RunHistoryItem {
  run: RunRecord; id: string; title: string; status: RunStatus; engineId: string | null; profileId: string | null;
  startedAt: number; updatedAt: number; finishedAt: number | null;
  localOutputPath: string | null; localOutputExists: boolean; latestCheckpoint: LocalCheckpointInfo | null;
  canResume: boolean; resumeBlockedReason?: string;
  supportsResume: boolean; supportsMidSampling: boolean; supportsGracefulStop: boolean;
  sampleCount: number; lossHistory: LossHistoryPoint[];
}
export interface RunWizardPatch {
  datasetId?: string; datasetProviderId?: string; engineId?: string; profileId?: string; recipeId?: string; providerId?: string;
  jobName?: string; triggerWord?: string; steps?: number; loraRank?: number; learningRate?: number; resolution?: number;
  batchSize?: number; gradAccum?: number; optimizer?: string; scheduler?: string; dtype?: 'bf16' | 'fp16' | 'fp32';
  seed?: number | null; quantizeMode?: string; quantize?: boolean; cacheTextEmbeddings?: boolean; gradientCheckpointing?: boolean;
  saveEvery?: number; disableSampling?: boolean; sampleEvery?: number; samplePrompts?: string[];
  resumeCheckpointPath?: string; modelNameOrPath?: string; extraConfig: Record<string, unknown>;
  hardware?: GpuTier; highMem?: boolean; minVramGb?: number; reuseSession?: string; retryIntervalSec?: number;
  maxAttempts?: number; useCloudCache?: boolean; preferMirror?: boolean; useDrive?: boolean; driveSubdir?: string; autoStopOnFinish?: boolean;
}

const isPlainRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const normCase = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const isInsideRoot = (rootReal: string, targetReal: string): boolean => {
  const rel = path.relative(normCase(rootReal), normCase(targetReal));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

function pathHasRunId(dirPath: string, runId: string): boolean {
  const cleanId = runId.trim();
  if (!cleanId) return false;
  const cleaned = cleanId.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').replace(/\.{2,}/g, '_');
  const safeId = cleaned.length > 64 ? cleaned.slice(-64) : cleaned;
  const [base, raw, safe] = [normCase(path.basename(path.resolve(dirPath))), normCase(cleanId), normCase(safeId)];
  return base === raw || (safe !== '' && base === safe) || base.endsWith(`__${raw}`) || (safe !== '' && base.endsWith(`__${safe}`))
    || (raw.length >= 6 && (base.endsWith(`_${raw}`) || base.endsWith(`-${raw}`)));
}

function normalizeArtifactDirKey(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return '';
  let resolved = path.resolve(trimmed);
  try { resolved = fs.realpathSync(resolved); } catch { /* lexical fallback */ }
  const rootLen = path.parse(resolved).root.length;
  while (resolved.length > rootLen && (resolved.endsWith('\\') || resolved.endsWith('/'))) resolved = resolved.slice(0, -1);
  return normCase(resolved);
}

function parseCheckpointStep(fileName: string): number | undefined {
  const step = parseWeightStep(fileName);
  if (step !== undefined) return step;
  let raw: string | undefined;
  for (const m of fileName.matchAll(EPOCH_IN_NAME_RE)) if (m[1]) raw = m[1];
  const n = raw ? Number(raw) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function pickLatestCheckpoint(found: readonly LocalCheckpointInfo[]): LocalCheckpointInfo | null {
  if (found.length === 0) return null;
  const stepped = found.filter((c) => c.step !== undefined), unstepped = found.filter((c) => c.step === undefined);
  stepped.sort((a, b) => ((b.step ?? -1) - (a.step ?? -1)) || (b.mtimeMs - a.mtimeMs) || b.fileName.localeCompare(a.fileName));
  unstepped.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.fileName.localeCompare(a.fileName));
  const [bestS, bestU] = [stepped[0] ?? null, unstepped[0] ?? null];
  if (!bestS || !bestU) return bestS ?? bestU;
  return bestU.mtimeMs !== bestS.mtimeMs ? (bestU.mtimeMs > bestS.mtimeMs ? bestU : bestS)
    : bestU.fileName.localeCompare(bestS.fileName) > 0 ? bestU : bestS;
}

function walkCheckpoints(
  rootReal: string, dir: string, relPrefix: string, depth: number, visited: Set<string>,
  resumeFp: WeightFingerprint | null, out: LocalCheckpointInfo[], stats: { filtered: number; corrupt: number },
): void {
  if (depth > MAX_SCAN_DEPTH) return;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    let lst: fs.Stats, realTarget: string;
    try { lst = fs.lstatSync(full); if (lst.isSymbolicLink()) continue; realTarget = fs.realpathSync(full); } catch { continue; }
    if (!isInsideRoot(rootReal, realTarget)) continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (lst.isDirectory()) {
      if (isExcludedArtifactDirName(entry.name)) { stats.filtered += 1; continue; }
      const key = normCase(realTarget);
      if (!visited.has(key)) { visited.add(key); walkCheckpoints(rootReal, full, rel, depth + 1, visited, resumeFp, out, stats); }
      continue;
    }
    if (!lst.isFile() || lst.size <= 0) continue;
    const cls = classifyArtifactPath(rel, { fullPath: full });
    if (!cls.ok) { if (cls.kind === 'corrupt_safetensors' || cls.kind === 'corrupt_archive') stats.corrupt += 1; else if (cls.kind !== 'non_model_ext' && cls.kind !== 'invalid_path') stats.filtered += 1; continue; }
    if (isUnchangedResumeInput({ fullPath: full, size: lst.size }, resumeFp)) { stats.filtered += 1; continue; }
    const step = parseCheckpointStep(entry.name);
    out.push({ path: full, fileName: entry.name, sizeBytes: lst.size, mtimeMs: lst.mtimeMs, ...(step !== undefined ? { step } : {}) });
  }
}

export function scanRunLocalArtifacts(run: RunRecord, _localOutputRoot?: string): {
  localOutputPath: string | null; localOutputExists: boolean; latestCheckpoint: LocalCheckpointInfo | null; filteredNonDeliverableCount?: number; filteredCorruptCount?: number;
} {
  const recM = typeof run.metrics?.localOutputPath === 'string' ? run.metrics.localOutputPath.trim() : '';
  const recC = typeof run.config?.localOutputDir === 'string' ? run.config.localOutputDir.trim() : '';
  const fromMetrics = recM && !recM.includes('\0') ? path.resolve(recM) : '';
  const fromConfig = !fromMetrics && recC && !recC.includes('\0') && pathHasRunId(recC, run.id) ? path.resolve(recC) : '';
  const targetDir = fromMetrics || fromConfig;
  if (!targetDir) return { localOutputPath: null, localOutputExists: false, latestCheckpoint: null };

  const found: LocalCheckpointInfo[] = [], stats = { filtered: 0, corrupt: 0 }, resumeFp = resolveResumeInputFingerprint(run);
  let exists = false;
  try {
    const lst = fs.lstatSync(targetDir);
    if (!lst.isSymbolicLink() && lst.isDirectory()) {
      const rootReal = fs.realpathSync(targetDir); exists = true;
      walkCheckpoints(rootReal, targetDir, '', 0, new Set<string>([normCase(rootReal)]), resumeFp, found, stats);
    }
  } catch { /* dir absent or unreadable */ }
  const latestCheckpoint = pickLatestCheckpoint(found);
  if (!fromMetrics && (!exists || (!latestCheckpoint && stats.corrupt === 0))) return { localOutputPath: null, localOutputExists: false, latestCheckpoint: null };
  const exposeDir = Boolean(fromMetrics || latestCheckpoint);
  return { localOutputPath: exposeDir ? targetDir : null, localOutputExists: exposeDir ? exists : false, latestCheckpoint, ...(stats.filtered > 0 ? { filteredNonDeliverableCount: stats.filtered } : {}), ...(stats.corrupt > 0 ? { filteredCorruptCount: stats.corrupt } : {}) };
}

function hasSharedDirectoryConflict(run: RunRecord, targetDir: string, allTrainRuns: readonly RunRecord[]): boolean {
  if (!targetDir || pathHasRunId(targetDir, run.id)) return false;
  const targetKey = normalizeArtifactDirKey(targetDir);
  if (!targetKey) return false;
  for (const other of allTrainRuns) {
    if (other.id === run.id) continue;
    const om = typeof other.metrics?.localOutputPath === 'string' ? other.metrics.localOutputPath.trim() : '';
    const oc = typeof other.config?.localOutputDir === 'string' ? other.config.localOutputDir.trim() : '';
    if ((om && normalizeArtifactDirKey(om) === targetKey) || (oc && normalizeArtifactDirKey(oc) === targetKey)) return true;
  }
  return false;
}

const getRunProfileId = (run: RunRecord): string => {
  const cfg = isPlainRecord(run.config) ? run.config : {};
  if (typeof cfg.profileId === 'string' && cfg.profileId.trim()) return cfg.profileId.trim();
  return typeof cfg.recipeId === 'string' && cfg.recipeId.trim() ? cfg.recipeId.trim() : '';
};

export function buildWizardPatchFromRunConfig(
  run: RunRecord, opts: { mode: 'resume' | 'reproduce'; resumeCheckpointPath?: string },
): RunWizardPatch {
  const cfg = isPlainRecord(run.config) ? run.config : {};
  const rawExtra = isPlainRecord(cfg.extraConfig) ? cfg.extraConfig : {};
  const extraConfig: Record<string, unknown> = {};
  for (const k of Object.keys(rawExtra)) {
    if (FORBIDDEN_KEYS.has(k) || k === 'qtype' || k === INTERNAL_RESUME_FINGERPRINT_KEY || k === 'resumeInputFingerprint' || (opts.mode === 'reproduce' && k === 'resumeCheckpointPath')) continue;
    if (rawExtra[k] !== undefined) extraConfig[k] = structuredClone(rawExtra[k]);
  }
  const patch: RunWizardPatch = { extraConfig };
  const pickStr = (raw: unknown, allowEmpty = false): string | undefined => typeof raw === 'string' && (allowEmpty || raw.trim().length > 0) ? (allowEmpty ? raw : raw.trim()) : undefined;
  const pickPos = (raw: unknown): number | undefined => (typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined);
  const pickBool = (a: unknown, b?: unknown): boolean | undefined => (typeof a === 'boolean' ? a : typeof b === 'boolean' ? b : undefined);
  const assign = <K extends keyof RunWizardPatch>(k: K, v: RunWizardPatch[K] | undefined): void => { if (v !== undefined) patch[k] = v; };
  assign('datasetId', pickStr(cfg.datasetId)); assign('datasetProviderId', pickStr(cfg.datasetProviderId));
  assign('engineId', pickStr(cfg.engineId) ?? pickStr(run.engineId));
  const profileId = getRunProfileId(run);
  if (profileId) { patch.profileId = profileId; patch.recipeId = pickStr(cfg.recipeId) ?? profileId; }
  assign('providerId', pickStr(cfg.providerId) ?? pickStr(run.providerId));
  assign('jobName', pickStr(cfg.jobName) ?? pickStr(run.title)); assign('triggerWord', pickStr(cfg.triggerWord, true));
  assign('steps', pickPos(cfg.steps)); assign('loraRank', pickPos(cfg.loraRank)); assign('learningRate', pickPos(cfg.learningRate));
  assign('resolution', pickPos(cfg.resolution)); assign('batchSize', pickPos(cfg.batchSize)); assign('gradAccum', pickPos(cfg.gradAccum));
  assign('saveEvery', pickPos(cfg.saveEvery)); assign('sampleEvery', pickPos(cfg.sampleEvery ?? rawExtra.sampleEvery));
  assign('optimizer', pickStr(cfg.optimizer) ?? pickStr(rawExtra.optimizer)); assign('scheduler', pickStr(cfg.scheduler) ?? pickStr(rawExtra.scheduler));
  const rawDtype = pickStr(cfg.dtype) ?? pickStr(rawExtra.dtype);
  if (rawDtype && DTYPE_SET.has(rawDtype)) patch.dtype = rawDtype as 'bf16' | 'fp16' | 'fp32';
  const parsedSeed = parseSeedInput(cfg.seed !== undefined ? cfg.seed : rawExtra.seed);
  patch.seed = parsedSeed.status === 'valid' ? parsedSeed.value : null;
  if (parsedSeed.status === 'valid') extraConfig.seed = parsedSeed.value; else delete extraConfig.seed;
  const rawQm = pickStr(cfg.quantizeMode) ?? pickStr(rawExtra.quantizeMode) ?? (cfg.quantize === false || rawExtra.quantize === false ? 'none' : undefined);
  if (rawQm !== undefined) { patch.quantizeMode = rawQm; patch.quantize = rawQm.toLowerCase() !== 'none'; }
  else assign('quantize', pickBool(cfg.quantize, rawExtra.quantize));
  assign('cacheTextEmbeddings', pickBool(cfg.cacheTextEmbeddings, rawExtra.cacheTextEmbeddings));
  assign('gradientCheckpointing', pickBool(cfg.gradientCheckpointing, rawExtra.gradientCheckpointing));
  assign('disableSampling', pickBool(cfg.disableSampling, rawExtra.disableSampling));
  const rawPrompts = Array.isArray(cfg.samplePrompts) ? cfg.samplePrompts : Array.isArray(rawExtra.samplePrompts) ? rawExtra.samplePrompts : undefined;
  if (rawPrompts) patch.samplePrompts = rawPrompts.filter((x): x is string => typeof x === 'string').map((s) => s.trim()).filter(Boolean);
  assign('modelNameOrPath', pickStr(cfg.modelNameOrPath) ?? pickStr(rawExtra.modelNameOrPath));
  if (typeof cfg.hardware === 'string' && GPU_SET.has(cfg.hardware)) patch.hardware = cfg.hardware as GpuTier;
  assign('highMem', pickBool(cfg.highMem));
  if (typeof cfg.minVramMib === 'number' && Number.isFinite(cfg.minVramMib) && cfg.minVramMib >= 0) patch.minVramGb = Math.round((cfg.minVramMib / 1024) * 100) / 100;
  else if (typeof cfg.minVramGb === 'number' && Number.isFinite(cfg.minVramGb) && cfg.minVramGb >= 0) patch.minVramGb = cfg.minVramGb;
  assign('reuseSession', pickStr(cfg.reuseSession, true)); assign('retryIntervalSec', pickPos(cfg.retryIntervalSec));
  assign('maxAttempts', pickPos(cfg.maxAttempts)); assign('useCloudCache', pickBool(cfg.useCloudCache));
  assign('preferMirror', pickBool(cfg.preferMirror)); assign('useDrive', pickBool(cfg.useDrive));
  assign('driveSubdir', pickStr(cfg.driveSubdir)); assign('autoStopOnFinish', pickBool(cfg.autoStopOnFinish));
  if (opts.mode === 'resume' && opts.resumeCheckpointPath) patch.resumeCheckpointPath = opts.resumeCheckpointPath;
  else { delete patch.resumeCheckpointPath; delete extraConfig.resumeCheckpointPath; }
  return patch;
}

export function registerHistoryRoutes(ctx: PluginContext, getLocalOutputRoot: () => string): void {
  const listAllTrainRuns = (): RunRecord[] => (typeof ctx.runs.listRuns === 'function' ? ctx.runs.listRuns({ kind: 'train', pluginId: ctx.pluginId, limit: 200 }) : []).filter((r) => r.pluginId === ctx.pluginId && r.kind === 'train');
  const resolveProfile = async (run: RunRecord, cache?: Map<string, ModelProfile | null>): Promise<ModelProfile | null> => {
    const engineId = run.engineId || (typeof run.config?.engineId === 'string' ? run.config.engineId : ''), profileId = getRunProfileId(run);
    if (!engineId || !profileId) return null;
    const key = `${engineId}::${profileId}`;
    if (cache?.has(key)) return cache.get(key) ?? null;
    const engine = ctx.registry?.getTrainingEngine(engineId);
    const prof = engine ? (await resolveEngineProfile(engine, profileId))?.profile ?? null : null;
    cache?.set(key, prof); return prof;
  };
  const evaluateResume = (run: RunRecord, allRuns: readonly RunRecord[], outputRoot: string, supportsResume: boolean, forResumeRoute: boolean) => {
    const artifacts = scanRunLocalArtifacts(run, outputRoot);
    const sharedConflict = artifacts.localOutputPath !== null && hasSharedDirectoryConflict(run, artifacts.localOutputPath, allRuns);
    const latestCheckpoint = sharedConflict ? null : artifacts.latestCheckpoint;
    const canResume = supportsResume && !sharedConflict && latestCheckpoint !== null;
    const baseNoWeight = forResumeRoute ? NO_VALID_WEIGHT_RESUME_REASON : NO_VALID_WEIGHT_LIST_REASON;
    const hasCorrupt = (artifacts.filteredCorruptCount ?? 0) > 0;
    const noWeightReason = hasCorrupt ? CORRUPT_WEIGHT_REASON : (artifacts.filteredNonDeliverableCount ?? 0) > 0 ? `${baseNoWeight}${EXCLUDED_ONLY_SUFFIX}` : baseNoWeight;
    const reason = !supportsResume ? '当前模型画像不支持断点续训'
      : !artifacts.localOutputPath ? (hasCorrupt ? CORRUPT_WEIGHT_REASON : NO_OWNED_DIR_REASON)
      : sharedConflict ? SHARED_DIR_CONFLICT_REASON : !latestCheckpoint ? noWeightReason : undefined;
    return { artifacts, latestCheckpoint, canResume, reason };
  };

  ctx.registerRoute({
    method: 'GET', path: '/runs/history',
    handler: async (req) => {
      const rawLimit = Number(req.query.limit ?? 50);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.round(rawLimit)) : 50;
      const allTrainRuns = listAllTrainRuns(), filtered = [...allTrainRuns].sort((a, b) => b.startedAt - a.startedAt).slice(0, limit);
      const cache = new Map<string, ModelProfile | null>(), outputRoot = getLocalOutputRoot(), runs: RunHistoryItem[] = [];
      for (const run of filtered) {
        const engine = run.engineId ? ctx.registry?.getTrainingEngine(run.engineId) : null, profile = await resolveProfile(run, cache);
        const supportsGracefulStop = Boolean(engine && typeof engine.buildGracefulStopScript === 'function');
        const supportsMidSampling = Boolean(engine && typeof engine.buildOnDemandSampleScript === 'function' && profile?.capabilities.supportsMidSampling !== false && run.config?.supportsMidSampling !== false);
        const supportsResume = Boolean((profile ? profile.capabilities.supportsResume !== false : true) && run.config?.supportsResume !== false);
        const { artifacts, latestCheckpoint, canResume, reason } = evaluateResume(run, allTrainRuns, outputRoot, supportsResume, false);
        runs.push({
          run, id: run.id, title: run.title, status: run.status, engineId: run.engineId ?? null, profileId: getRunProfileId(run) || null,
          startedAt: run.startedAt, updatedAt: run.updatedAt, finishedAt: run.finishedAt,
          localOutputPath: artifacts.localOutputPath, localOutputExists: artifacts.localOutputExists, latestCheckpoint, canResume,
          ...(reason ? { resumeBlockedReason: reason } : {}), supportsResume, supportsMidSampling, supportsGracefulStop,
          sampleCount: Array.isArray(run.metrics?.samples) ? run.metrics.samples.length : 0,
          lossHistory: Array.isArray(run.metrics?.lossHistory) ? run.metrics.lossHistory : [],
        });
      }
      return { body: { ok: true, runs } };
    },
  });

  ctx.registerRoute({
    method: 'POST', path: '/runs/:id/resume',
    handler: async (req) => {
      const runId = (req.params.id ?? '').trim();
      if (!runId) return { status: 400, body: { ok: false, error: '缺少任务 ID' } };
      if (req.body !== undefined && req.body !== null && !isPlainRecord(req.body)) return { status: 400, body: { ok: false, error: '请求体必须为 JSON 对象' } };
      const mode = isPlainRecord(req.body) && req.body.mode !== undefined ? req.body.mode : 'resume';
      if (mode !== 'resume' && mode !== 'reproduce') return { status: 400, body: { ok: false, error: 'mode 仅支持 resume 或 reproduce' } };
      const run = ctx.runs.getRun(runId);
      if (!run || run.pluginId !== ctx.pluginId) return { status: 404, body: { ok: false, error: '找不到指定的历史训练任务' } };
      if (mode === 'reproduce') return { body: { ok: true, mode: 'reproduce', runId: run.id, wizardPatch: buildWizardPatchFromRunConfig(run, { mode: 'reproduce' }) } };
      const profile = await resolveProfile(run);
      const supportsResume = Boolean((profile ? profile.capabilities.supportsResume !== false : true) && run.config?.supportsResume !== false);
      const { latestCheckpoint, canResume, reason } = evaluateResume(run, listAllTrainRuns(), getLocalOutputRoot(), supportsResume, true);
      if (!canResume || !latestCheckpoint) return { status: 400, body: { ok: false, error: reason || NO_VALID_WEIGHT_RESUME_REASON } };
      const wizardPatch = buildWizardPatchFromRunConfig(run, { mode: 'resume', resumeCheckpointPath: latestCheckpoint.path });
      return { body: { ok: true, mode: 'resume', runId: run.id, checkpoint: latestCheckpoint, resumeCheckpointPath: latestCheckpoint.path, wizardPatch } };
    },
  });

  ctx.registerRoute({
    method: 'GET', path: '/runs/:id/reproduce',
    handler: (req) => {
      const runId = (req.params.id ?? '').trim();
      if (!runId) return { status: 400, body: { ok: false, error: '缺少任务 ID' } };
      const run = ctx.runs.getRun(runId);
      if (!run || run.pluginId !== ctx.pluginId) return { status: 404, body: { ok: false, error: '找不到指定的历史训练任务' } };
      return { body: { ok: true, mode: 'reproduce', runId: run.id, wizardPatch: buildWizardPatchFromRunConfig(run, { mode: 'reproduce' }) } };
    },
  });
}
