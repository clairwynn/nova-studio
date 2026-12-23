import type { GpuTier, LossHistoryPoint, ModelProfileDtype, RunRecord, RunStatus, SampleImageEvent } from '@nova/plugin-sdk';
import { createDefaultWizardState, DEFAULT_GPU_TIERS, MANAGED_ADVANCED_FIELD_KEYS, type WizardFormState } from './wizardTypes.js';

export const ACTIVE_TRAIN_STATUSES: readonly RunStatus[] = [
  'grabbing', 'preflight', 'downloading', 'mounting', 'awaiting_auth',
  'uploading', 'installing', 'running', 'finishing', 'cancelling',
];
const ACTIVE_STATUS_SET: ReadonlySet<string> = new Set(ACTIVE_TRAIN_STATUSES);
export const isActiveTrainStatus = (status: string): boolean => ACTIVE_STATUS_SET.has(status);

export type PipelineStageId = 'grabbing' | 'preflight' | 'downloading' | 'installing' | 'running' | 'finishing';
export type PipelineStageState = 'completed' | 'active' | 'pending' | 'error' | 'stopped';
export interface PipelineStageDef { id: PipelineStageId; label: string }
export interface ResolvedPipelineStage extends PipelineStageDef { state: PipelineStageState }
export const TRAIN_PIPELINE_STAGES: readonly PipelineStageDef[] = [
  { id: 'grabbing', label: '抢卡' }, { id: 'preflight', label: '预检' },
  { id: 'downloading', label: '下载' }, { id: 'installing', label: '安装' },
  { id: 'running', label: '训练' }, { id: 'finishing', label: '交付' },
];

export interface RunMetricsExtended {
  step?: number; totalSteps?: number; loss?: number; lr?: number; vramUsedGb?: number; gpuVramGb?: number;
  speedText?: string; message?: string; authUrl?: string; authAccountEmail?: string;
  localOutputPath?: string; driveOutputPath?: string; autoStopped?: boolean;
  lossHistory?: LossHistoryPoint[]; samples?: SampleImageEvent[];
  preflightOk?: boolean; oomDetected?: boolean; latestCheckpoint?: string; gracefulStopRequested?: boolean;
}
export interface SamplePreviewItem {
  key: string; runId: string; step: number; promptIndex: number; file: string; url: string; remotePath: string; createdAt: number;
}
export interface SampleStepGroup { step: number; items: SamplePreviewItem[] }
export interface HistoryCheckpointInfo { path: string; fileName: string; sizeBytes: number; mtimeMs: number; step?: number }
export interface RunHistoryItem {
  run: RunRecord; latestCheckpoint?: HistoryCheckpointInfo | string | null; localOutputPath?: string | null;
  localOutputExists?: boolean; canResume: boolean; resumeBlockedReason?: string; resumeDisabledReason?: string;
  supportsResume?: boolean; supportsMidSampling?: boolean; supportsGracefulStop?: boolean;
  sampleCount: number; lossHistory: LossHistoryPoint[];
}
export interface RunHistoryResponse { ok?: boolean; runs?: RunHistoryItem[]; items?: RunHistoryItem[] }
export interface RunConfigPatchResponse {
  ok?: boolean; mode?: 'resume' | 'reproduce'; runId?: string; checkpoint?: HistoryCheckpointInfo | null;
  resumeCheckpointPath?: string; wizardPatch?: Record<string, unknown>; config?: Record<string, unknown>; error?: string;
}
export interface InterventionActionResponse {
  ok?: boolean; error?: string; message?: string; runId?: string; gracefulStopRequested?: boolean; requested?: boolean;
  stopSessionRequested?: boolean; sessionProtected?: boolean; protectedReason?: 'protected_gpu' | 'reused_session' | string;
  sample?: SampleImageEvent & { previewUrl?: string; file?: string }; previewUrl?: string;
}

const PROTECTED_GPU_RE = /\bG4\b|RTX\s*PRO\s*6000/i;
const GPU_SET: ReadonlySet<string> = new Set(['T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1', 'CPU']);
const DTYPE_SET: ReadonlySet<string> = new Set(['bf16', 'fp16', 'fp32']);
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const STRIPPED_EXTRA_KEYS: ReadonlySet<string> = new Set(['useCloudCache', 'preferMirror', 'driveOutputDir']);
const STATUS_LABELS: Readonly<Record<string, string>> = {
  idle: '空闲', grabbing: '抢卡中', preflight: '预检中', downloading: '下载中', mounting: '挂载中',
  awaiting_auth: '待授权', uploading: '上传中', installing: '安装中', running: '训练中',
  finishing: '交付中', cancelling: '中止中', completed: '已完成', stopped: '已停止', failed: '失败',
};

export const getRunStatusLabel = (status: RunStatus | string): string => STATUS_LABELS[status] ?? status;
export const getRunStatusTone = (status: RunStatus | string): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' =>
  status === 'completed' ? 'success' : status === 'failed' ? 'danger'
    : status === 'awaiting_auth' || status === 'cancelling' ? 'warning'
      : isActiveTrainStatus(status) ? 'accent' : 'neutral';
export const getRunMetrics = (run: RunRecord): RunMetricsExtended => (run.metrics ?? {}) as RunMetricsExtended;
export const getCheckpointLabel = (ckpt: HistoryCheckpointInfo | string | null | undefined): string =>
  !ckpt ? '' : typeof ckpt === 'string' ? extractSampleFileName(ckpt) : (ckpt.fileName || extractSampleFileName(ckpt.path));

function inferTerminalStageIndex(run: RunRecord): number {
  const m = getRunMetrics(run);
  const msg = m.message ?? '';
  if (m.localOutputPath || m.driveOutputPath || /回传|产物|交付/.test(msg)) return 5;
  if ((typeof m.step === 'number' && m.step > 0) || typeof m.loss === 'number' || (m.lossHistory?.length ?? 0) > 0) return 4;
  if (/安装|引擎|环境/.test(msg)) return 3;
  if (/下载|上传|挂载|授权/.test(msg)) return 2;
  if (m.preflightOk === false || /预检/.test(msg)) return 1;
  return run.session ? 2 : 0;
}

export function resolvePipelineStages(run: RunRecord): ResolvedPipelineStage[] {
  const st = run.status;
  if (st === 'completed') return TRAIN_PIPELINE_STAGES.map((s) => ({ ...s, state: 'completed' }));
  if (st === 'idle') return TRAIN_PIPELINE_STAGES.map((s) => ({ ...s, state: 'pending' }));
  if (st === 'failed' || st === 'stopped') {
    const idx = inferTerminalStageIndex(run);
    const term: PipelineStageState = st === 'failed' ? 'error' : 'stopped';
    return TRAIN_PIPELINE_STAGES.map((s, i) => ({ ...s, state: i < idx ? 'completed' : i === idx ? term : 'pending' }));
  }
  const activeIdx = st === 'grabbing' ? 0 : st === 'preflight' ? 1
    : st === 'downloading' || st === 'mounting' || st === 'awaiting_auth' || st === 'uploading' ? 2
      : st === 'installing' ? 3 : st === 'running' || st === 'cancelling' ? 4 : 5;
  return TRAIN_PIPELINE_STAGES.map((s, i) => ({ ...s, state: i < activeIdx ? 'completed' : i === activeIdx ? 'active' : 'pending' }));
}

export function isProtectedRunSession(run: RunRecord): { isG4: boolean; isReused: boolean; protected: boolean } {
  const hw = String(run.session?.hardware ?? run.config?.hardware ?? '');
  const gpuName = String(run.session?.gpuName ?? '');
  const isG4 = hw.trim().toUpperCase() === 'G4' || PROTECTED_GPU_RE.test(hw) || PROTECTED_GPU_RE.test(gpuName);
  const isReused = Boolean(run.session?.reused || (typeof run.config?.reuseSession === 'string' && run.config.reuseSession.trim()));
  return { isG4, isReused, protected: isG4 || isReused };
}

export function parseSpeedSecPerIter(speedText?: string): number | null {
  if (typeof speedText !== 'string' || !speedText.trim()) return null;
  const s = speedText.match(/([0-9]+(?:\.[0-9]+)?)\s*s\s*\/\s*it/i);
  if (s) { const v = Number(s[1]); return Number.isFinite(v) && v > 0 ? v : null; }
  const it = speedText.match(/([0-9]+(?:\.[0-9]+)?)\s*it\s*\/\s*s/i);
  if (it) { const v = Number(it[1]); return Number.isFinite(v) && v > 0 ? 1 / v : null; }
  return null;
}

export function formatEtaShort(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `${Math.max(1, Math.ceil(seconds))}s`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return m > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${h}h`;
}

export function computeRemainingSeconds(step?: number, totalSteps?: number, speedText?: string): number | null {
  if (typeof step !== 'number' || typeof totalSteps !== 'number' || !Number.isFinite(step) || !Number.isFinite(totalSteps) || totalSteps <= 0 || step >= totalSteps) return null;
  const sec = parseSpeedSecPerIter(speedText);
  return sec ? (totalSteps - Math.max(0, step)) * sec : null;
}

export function formatStepMetric(step?: number, totalSteps?: number): string {
  const s = typeof step === 'number' && Number.isFinite(step) ? Math.max(0, Math.round(step)) : null;
  const t = typeof totalSteps === 'number' && Number.isFinite(totalSteps) && totalSteps > 0 ? Math.round(totalSteps) : null;
  return t !== null ? `${s ?? 0} / ${t}` : s !== null ? `${s}` : '--';
}

export const formatLossMetric = (loss?: number): string => (typeof loss === 'number' && Number.isFinite(loss) ? loss.toFixed(4) : '--');

export function formatSpeedMetric(speedText?: string, step?: number, totalSteps?: number): { primary: string; etaText: string; combined: string } {
  const primary = typeof speedText === 'string' && speedText.trim() ? speedText.trim() : '--';
  const rem = computeRemainingSeconds(step, totalSteps, speedText);
  const etaText = rem !== null ? `剩 ${formatEtaShort(rem)}` : '';
  return { primary, etaText, combined: primary !== '--' && etaText ? `${primary} · ${etaText}` : primary };
}

export function resolveRunGpuVramGb(run: RunRecord): number | null {
  const m = getRunMetrics(run);
  if (typeof m.gpuVramGb === 'number' && Number.isFinite(m.gpuVramGb) && m.gpuVramGb > 0) return m.gpuVramGb;
  if (typeof run.config?.gpuVramGb === 'number' && Number.isFinite(run.config.gpuVramGb) && run.config.gpuVramGb > 0) return run.config.gpuVramGb;
  const hw = String(run.session?.hardware ?? run.config?.hardware ?? '').toUpperCase();
  if (hw === 'A100' && run.config?.highMem === true) return 80;
  return DEFAULT_GPU_TIERS.find((g) => g.tier === hw)?.vramGb ?? null;
}

export function formatVramMetric(vramUsedGb?: number, totalVramGb?: number | null): string {
  const used = typeof vramUsedGb === 'number' && Number.isFinite(vramUsedGb) && vramUsedGb >= 0 ? vramUsedGb : null;
  const total = typeof totalVramGb === 'number' && Number.isFinite(totalVramGb) && totalVramGb > 0 ? totalVramGb : null;
  return used !== null && total !== null ? `${used.toFixed(1)} / ${total.toFixed(1)} GB`
    : used !== null ? `${used.toFixed(1)} GB` : total !== null ? `-- / ${total.toFixed(1)} GB` : '--';
}

export function toSparklinePoints(lossHistory?: readonly LossHistoryPoint[]): Array<{ x: number; y: number }> {
  if (!Array.isArray(lossHistory) || lossHistory.length === 0) return [];
  const valid = lossHistory.filter((p): p is LossHistoryPoint => Boolean(p && Number.isFinite(p.step) && Number.isFinite(p.loss)));
  return (valid.length > 200 ? valid.slice(-200) : valid).map((p) => ({ x: p.step, y: p.loss }));
}

export function formatTimestampShort(ts?: number | null): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '--';
  const d = new Date(ts), p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function extractSampleFileName(localPreviewPath?: string, remotePath?: string): string {
  const src = (localPreviewPath || remotePath || '').trim();
  if (!src) return '';
  const parts = (src.split(/[?#]/)[0] ?? '').split(/[\\/]/).filter(Boolean);
  const raw = parts[parts.length - 1] ?? '';
  try { return decodeURIComponent(raw); } catch { return raw; }
}

export const buildSamplePreviewUrl = (apiBase: string, pluginId: string, runId: string, file: string): string =>
  `${apiBase ? apiBase.replace(/\/+$/, '') : ''}/api/plugins/${pluginId}/runs/${encodeURIComponent(runId)}/samples/${encodeURIComponent(file)}`;

export function extractRunSamples(run: RunRecord, apiBase: string, pluginId: string): SamplePreviewItem[] {
  const raw = getRunMetrics(run).samples;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>(), out: SamplePreviewItem[] = [];
  for (const s of raw) {
    const file = s && Number.isFinite(s.step) ? extractSampleFileName(s.localPreviewPath, s.remotePath) : '';
    const key = file ? `${run.id}:${file}` : '';
    if (!file || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key, runId: run.id, step: s.step, promptIndex: Number.isFinite(s.promptIndex) ? s.promptIndex : 0,
      file, url: buildSamplePreviewUrl(apiBase, pluginId, run.id, file),
      remotePath: s.remotePath || file, createdAt: Number.isFinite(s.createdAt) ? s.createdAt : 0,
    });
  }
  return out.sort((a, b) => a.step - b.step || a.promptIndex - b.promptIndex || a.createdAt - b.createdAt);
}

export function appendSampleFromEvent(
  prev: readonly SamplePreviewItem[],
  ev: { runId: string; step: number; previewUrl: string; promptIndex?: number; remotePath?: string },
  apiBase: string, pluginId: string,
): SamplePreviewItem[] {
  const file = extractSampleFileName(ev.previewUrl, ev.remotePath);
  const key = file ? `${ev.runId}:${file}` : '';
  if (!file || prev.some((item) => item.key === key)) return [...prev];
  const prefix = apiBase ? apiBase.replace(/\/+$/, '') : '';
  const url = /^https?:\/\//i.test(ev.previewUrl) ? ev.previewUrl
    : ev.previewUrl.startsWith('/') ? `${prefix}${ev.previewUrl}` : buildSamplePreviewUrl(apiBase, pluginId, ev.runId, file);
  const next: SamplePreviewItem = {
    key, runId: ev.runId, step: Number.isFinite(ev.step) ? ev.step : 0,
    promptIndex: typeof ev.promptIndex === 'number' && Number.isFinite(ev.promptIndex) ? ev.promptIndex : prev.filter((p) => p.step === ev.step).length,
    file, url, remotePath: ev.remotePath || file, createdAt: Date.now(),
  };
  return [...prev, next].sort((a, b) => a.step - b.step || a.promptIndex - b.promptIndex || a.createdAt - b.createdAt);
}

export function groupSamplesByStep(samples: readonly SamplePreviewItem[]): SampleStepGroup[] {
  const map = new Map<number, SamplePreviewItem[]>();
  for (const s of samples) { const list = map.get(s.step) ?? []; list.push(s); map.set(s.step, list); }
  return Array.from(map.entries()).sort((a, b) => a[0] - b[0]).map(([step, items]) => ({ step, items }));
}

const pickBool = (a: unknown, b: unknown, fb: boolean): boolean => (typeof a === 'boolean' ? a : typeof b === 'boolean' ? b : fb);
const pickPosInt = (v: unknown, fb: number): number => (typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.round(v) : fb);
const pickPosNum = (v: unknown, fb: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fb);
const pickStr = (v: unknown, fb: string): string => (typeof v === 'string' ? v.trim() : fb);
const pickSeed = (a: unknown, b: unknown): number | null => {
  const raw = a !== undefined ? a : b;
  if (raw === null || raw === '' || raw === undefined) return null;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 2_147_483_647 ? (raw === 0 ? 0 : raw) : null;
};

export interface ApplyRunConfigOptions { mode?: 'reproduce' | 'resume'; resumeCheckpointPath?: string; engineId?: string | null; providerId?: string }

export function applyRunConfigToWizardState(
  current: WizardFormState, rawConfig: Record<string, unknown> | null | undefined, opts: ApplyRunConfigOptions = {},
): WizardFormState {
  const base = createDefaultWizardState({ providerId: current.providerId, datasetId: current.datasetId, datasetProviderId: current.datasetProviderId });
  const cfg = rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig) ? rawConfig : {};
  const rawExtra = cfg.extraConfig && typeof cfg.extraConfig === 'object' && !Array.isArray(cfg.extraConfig) ? (cfg.extraConfig as Record<string, unknown>) : {};
  const extraConfig: Record<string, unknown> = {};
  for (const k of ['noiseScheduler', 'quantizeTe']) { if (cfg[k] !== undefined) extraConfig[k] = cfg[k]; }
  for (const [k, v] of Object.entries(rawExtra)) {
    if (!FORBIDDEN_KEYS.has(k) && !MANAGED_ADVANCED_FIELD_KEYS.has(k) && !STRIPPED_EXTRA_KEYS.has(k) && v !== undefined) extraConfig[k] = v;
  }
  const quantizeMode = pickStr(cfg.quantizeMode, '') || pickStr(rawExtra.quantizeMode, '') || (cfg.quantize === false || rawExtra.quantize === false ? 'none' : base.quantizeMode);
  const rawHw = pickStr(cfg.hardware, ''), rawDtype = pickStr(cfg.dtype, '') || pickStr(rawExtra.dtype, '');
  const rawPrompts = Array.isArray(cfg.samplePrompts) ? cfg.samplePrompts : Array.isArray(rawExtra.samplePrompts) ? rawExtra.samplePrompts : [];
  const minVramGb = typeof cfg.minVramGb === 'number' && Number.isFinite(cfg.minVramGb) && cfg.minVramGb >= 0 ? cfg.minVramGb
    : typeof cfg.minVramMib === 'number' && Number.isFinite(cfg.minVramMib) && cfg.minVramMib >= 0 ? Math.round((cfg.minVramMib / 1024) * 10) / 10 : base.minVramGb;
  const profileId = pickStr(cfg.profileId, '');
  const resumeCheckpointPath = opts.mode === 'reproduce' ? '' : opts.resumeCheckpointPath !== undefined ? opts.resumeCheckpointPath.trim() : pickStr(cfg.resumeCheckpointPath, '');

  return {
    ...base,
    datasetId: pickStr(cfg.datasetId, base.datasetId), datasetProviderId: pickStr(cfg.datasetProviderId, base.datasetProviderId),
    engineId: pickStr(cfg.engineId, '') || (opts.engineId ?? '') || current.engineId,
    profileId, recipeId: pickStr(cfg.recipeId, '') || profileId,
    jobName: pickStr(cfg.jobName, base.jobName) || base.jobName,
    triggerWord: typeof cfg.triggerWord === 'string' ? cfg.triggerWord.trim() : '',
    steps: pickPosInt(cfg.steps, base.steps), loraRank: pickPosInt(cfg.loraRank, base.loraRank),
    learningRate: pickPosNum(cfg.learningRate, base.learningRate), resolution: pickPosInt(cfg.resolution, base.resolution),
    batchSize: pickPosInt(cfg.batchSize, base.batchSize), gradAccum: pickPosInt(cfg.gradAccum, base.gradAccum),
    optimizer: pickStr(cfg.optimizer, '') || pickStr(rawExtra.optimizer, '') || base.optimizer,
    scheduler: pickStr(cfg.scheduler, '') || pickStr(rawExtra.scheduler, '') || base.scheduler,
    dtype: DTYPE_SET.has(rawDtype) ? (rawDtype as ModelProfileDtype) : base.dtype,
    seed: pickSeed(cfg.seed, rawExtra.seed), quantizeMode,
    cacheTextEmbeddings: pickBool(cfg.cacheTextEmbeddings, rawExtra.cacheTextEmbeddings, base.cacheTextEmbeddings),
    gradientCheckpointing: pickBool(cfg.gradientCheckpointing, rawExtra.gradientCheckpointing, base.gradientCheckpointing),
    saveEvery: pickPosInt(cfg.saveEvery, base.saveEvery),
    disableSampling: pickBool(cfg.disableSampling, rawExtra.disableSampling, base.disableSampling),
    sampleEvery: pickPosInt(cfg.sampleEvery, rawExtra.sampleEvery !== undefined ? pickPosInt(rawExtra.sampleEvery, base.sampleEvery) : base.sampleEvery),
    samplePrompts: rawPrompts.filter((x): x is string => typeof x === 'string').map((s) => s.trim()).filter(Boolean),
    resumeCheckpointPath, modelNameOrPath: pickStr(cfg.modelNameOrPath, '') || pickStr(rawExtra.modelNameOrPath, ''), extraConfig,
    providerId: pickStr(cfg.providerId, '') || opts.providerId || base.providerId,
    hardware: GPU_SET.has(rawHw) ? (rawHw as GpuTier) : base.hardware,
    highMem: pickBool(cfg.highMem, undefined, base.highMem), minVramGb,
    reuseSession: typeof cfg.reuseSession === 'string' ? cfg.reuseSession.trim() : '',
    retryIntervalSec: pickPosInt(cfg.retryIntervalSec, base.retryIntervalSec), maxAttempts: pickPosInt(cfg.maxAttempts, base.maxAttempts),
    useCloudCache: pickBool(cfg.useCloudCache, rawExtra.useCloudCache, base.useCloudCache),
    preferMirror: pickBool(cfg.preferMirror, rawExtra.preferMirror, base.preferMirror),
    useDrive: pickBool(cfg.useDrive, undefined, base.useDrive),
    driveSubdir: pickStr(cfg.driveSubdir, base.driveSubdir) || base.driveSubdir,
    autoStopOnFinish: pickBool(cfg.autoStopOnFinish, undefined, base.autoStopOnFinish),
  };
}
