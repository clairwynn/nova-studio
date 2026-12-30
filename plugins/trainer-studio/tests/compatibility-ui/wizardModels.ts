import type { DatasetRecord, GpuTier, ModelProfile, ModelProfileDtype, TrainingRecipe } from '@stelaxis/plugin-sdk';
import type { VramBudgetSegment } from '@stelaxis/ui';
import type {
  PreflightActionHint, PreflightActionKind, TrainerPreflightCheckItem, TrainerPreflightReport,
} from '../../src/preflightTypes.js';

export type {
  PreflightActionHint, PreflightActionKind, TrainerPreflightCheckItem, TrainerPreflightReport,
} from '../../src/preflightTypes.js';

export interface DatasetHealthSummary {
  totalImages: number; captionedCount: number; missingCaptionCount: number; emptyCaptionCount: number;
  captionReadErrorCount: number; corruptedCount: number; smallImageCount: number;
  suggestedResolution: number; readyForTraining: boolean; captionCoverage: number;
  status: 'ready' | 'warning' | 'error' | 'empty';
}

export type DatasetCatalogItem = DatasetRecord & { providerId: string; health: DatasetHealthSummary | null };
export type ProfileCatalogItem = ModelProfile & {
  engineId: string;
  supportsOneStepSmoke?: boolean;
  smokeUnsupportedReason?: string;
};

export interface EngineCatalogItem {
  id: string; displayName: string; description: string;
  versionInfo: { repoUrl?: string; pinnedRef: string; mode: 'pinned' | 'branch' | 'custom' };
  profiles: Array<ModelProfile & { supportsOneStepSmoke?: boolean; smokeUnsupportedReason?: string }>;
  recipes: TrainingRecipe[];
  supportsProfileImport: boolean; supportsUpdateCheck: boolean; supportsStorageFavorite?: boolean;
  supportsOneStepSmoke?: boolean; smokeUnsupportedReason?: string;
}

export interface ProviderCatalogItem {
  id: string; displayName: string; supportsStorageMount: boolean; supportsDirTransfer: boolean;
}

export interface GpuTierOption {
  tier: GpuTier; vramGb: number; label: string; isProtected?: boolean;
}

export interface UserTrainingPreset {
  id: string; name: string; engineId: string; profileId: string;
  hardware?: GpuTier; config: Record<string, unknown>; createdAt: number; updatedAt: number;
}

export interface CatalogResponse {
  engines: EngineCatalogItem[]; profiles: ProfileCatalogItem[];
  datasets: DatasetCatalogItem[]; providers: ProviderCatalogItem[]; presets: UserTrainingPreset[];
  hasDatasetProvider: boolean; hasStorageCloud: boolean; hasWorkflowAutomation: boolean;
  datasetManagePath: string | null; gpuTiers: GpuTierOption[];
  smokeSeenProfileIds?: string[];
  supportsOneStepSmoke?: boolean;
  smokeUnsupportedReason?: string;
}

export interface SmokeSupportInfo {
  supported: boolean;
  reason?: string;
}

export interface EstimateConflict {
  id: string; severity: 'error' | 'warning'; message: string; autoFixPatch?: Record<string, unknown>;
}

export interface EstimateResponse {
  estimatedVramGb: number; gpuVramGb: number; estimatedDurationMin: number; estimatedCu: number;
  vramSegments: VramBudgetSegment[]; conflicts: EstimateConflict[];
  autoFixPatch?: Record<string, unknown>; resolvedConfig: Record<string, unknown>;
}

export interface WizardPreflightResponse {
  ok?: boolean; report?: TrainerPreflightReport; preflightReport?: TrainerPreflightReport;
  estimate?: EstimateResponse; error?: string;
}

export interface PreflightBlockingSummary {
  reason: string; action: PreflightActionHint | null; blockingCheck: TrainerPreflightCheckItem | null;
}

export interface WizardFormState {
  datasetId: string; datasetProviderId: string; engineId: string; profileId: string; recipeId: string;
  localDatasetPath?: string; storageFavorite?: string; storageFavoriteIdentity?: string; autoRelayOnDisconnect?: boolean;
  jobName: string; triggerWord: string; steps: number; loraRank: number; learningRate: number;
  resolution: number; batchSize: number; gradAccum: number; optimizer: string; scheduler: string;
  dtype: ModelProfileDtype; seed: number | null; quantizeMode: string;
  cacheTextEmbeddings: boolean; gradientCheckpointing: boolean; saveEvery: number;
  disableSampling: boolean; sampleEvery: number; samplePrompts: string[];
  resumeCheckpointPath: string; modelNameOrPath: string; extraConfig: Record<string, unknown>;
  providerId: string; hardware: GpuTier; highMem: boolean; minVramGb: number; reuseSession: string;
  retryIntervalSec: number; maxAttempts: number; useCloudCache: boolean; preferMirror: boolean; autoRetry?: boolean; expectedAccountId?: string;
  useDrive: boolean; driveSubdir: string; autoStopOnFinish: boolean; enableSmokeTest: boolean;
}

export interface EstimateTrainRequest {
  engineId: string; profileId?: string; recipeId?: string;
  hardware: GpuTier; highMem?: boolean; config: Record<string, unknown>;
}

export interface BuildStartTrainOptions {
  supportsStorageMount?: boolean; hasStorageCloud?: boolean; hasWorkflowAutomation?: boolean;
}

export interface StartTrainRequest {
  jobName: string; engineId: string; profileId?: string; recipeId: string;
  datasetId: string; datasetProviderId?: string; providerId?: string;
  localDatasetPath?: string; storageFavorite?: string; storageFavoriteIdentity?: string; autoRelayOnDisconnect?: boolean;
  hardware: GpuTier; highMem?: boolean; minVramMib: number; reuseSession?: string;
  autoRetry: boolean; retryIntervalSec: number; maxAttempts: number; expectedAccountId?: string;
  useDrive: boolean; driveSubdir: string; autoStopOnFinish: boolean; enableSmokeTest: boolean;
  useCloudCache?: boolean; preferMirror?: boolean;
  triggerWord: string; steps: number; loraRank: number; learningRate: number;
  resolution: number; batchSize: number; gradAccum: number; optimizer: string; scheduler: string;
  dtype: ModelProfileDtype; seed?: number; quantizeMode: string; quantize: boolean;
  cacheTextEmbeddings: boolean; gradientCheckpointing: boolean; saveEvery: number;
  disableSampling: boolean; sampleEvery: number; samplePrompts: string[];
  resumeCheckpointPath?: string; modelNameOrPath?: string; extraConfig: Record<string, unknown>;
}

export const DEFAULT_GPU_TIERS: readonly GpuTierOption[] = [
  { tier: 'T4', vramGb: 15, label: 'T4 · 15 GB' },
  { tier: 'L4', vramGb: 22.5, label: 'L4 · 22.5 GB' },
  { tier: 'A100', vramGb: 40, label: 'A100 · 40 GB' },
  { tier: 'H100', vramGb: 80, label: 'H100 · 80 GB' },
  { tier: 'G4', vramGb: 96, label: 'G4 · 96 GB', isProtected: true },
];

export const MANAGED_ADVANCED_FIELD_KEYS: ReadonlySet<string> = new Set([
  'modelNameOrPath', 'optimizer', 'scheduler', 'dtype', 'seed', 'quantizeMode', 'quantize', 'qtype',
  'cacheTextEmbeddings', 'gradientCheckpointing', 'saveEvery', 'disableSampling', 'sampleEvery',
  'samplePrompts', 'resumeCheckpointPath', 'batchSize', 'gradAccum', 'steps', 'loraRank', 'learningRate', 'resolution',
]);

export const DEFAULT_SMOKE_UNSUPPORTED_REASON =
  '当前引擎或自定义脚本模板未声明受控 1 步冒烟能力；开启开关将在预检或启动时显式拦截，关闭后可直走原训练路径';

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
const SECRET_RE = /\b(?:hf_[A-Za-z0-9_-]{6,}|Bearer\s+[A-Za-z0-9._~+/=-]{6,}|(?:civitai[_-]?token|api[_-]?key|access_?token|token)\s*[:=]\s*[^\s,;'"&]+)/gi;
const TRACE_RE = /Traceback\s*\(most recent call last\)|^\s*File\s+"[^"]+",\s*line\s+\d+/im;
const ACTION_LABELS: Readonly<Record<PreflightActionKind, string>> = {
  open_settings_hf: '去填写 HF_TOKEN', open_settings_civitai: '去填写 Civitai Token',
  open_dataset: '前往检查数据集', apply_autofix: '自动开启低显存策略',
  open_plugins: '前往插件中心', switch_gpu: '切换更高显存显卡',
  disable_smoke: '关闭冒烟并重试',
};
const ACTION_ROUTES: Readonly<Partial<Record<PreflightActionKind, string>>> = {
  open_settings_hf: '/settings', open_settings_civitai: '/settings',
  open_dataset: '/p/stelaxis.dataset-studio', open_plugins: '/plugins',
};

export const resolveDefaultEnableSmokeTest = (
  profileId: string,
  smokeSeenProfileIds?: readonly string[],
  supportsOneStepSmoke = true,
): boolean => {
  if (supportsOneStepSmoke === false) return false;
  const id = profileId.trim();
  return !id || !Array.isArray(smokeSeenProfileIds) || !smokeSeenProfileIds.includes(id);
};

export function resolveSmokeSupportInfo(opts: {
  engine?: Pick<EngineCatalogItem, 'supportsOneStepSmoke' | 'smokeUnsupportedReason'> | null;
  profile?: { supportsOneStepSmoke?: boolean; smokeUnsupportedReason?: string } | null;
  catalog?: Pick<CatalogResponse, 'supportsOneStepSmoke' | 'smokeUnsupportedReason'> | null;
  extraConfig?: Record<string, unknown> | null;
}): SmokeSupportInfo {
  const extra = opts.extraConfig ?? null;
  const extraCmd = (typeof extra?.customSmokeScript === 'string' && extra.customSmokeScript.trim())
    || (typeof extra?.smokeCommand === 'string' && extra.smokeCommand.trim()) || '';
  if (extra?.controlledSmokeTemplate === true && extraCmd) return { supported: true };
  const hasCustomLaunch = typeof extra?.customLaunchTemplate === 'string' && extra.customLaunchTemplate.trim().length > 0;
  if (hasCustomLaunch) {
    return {
      supported: false,
      reason: opts.engine?.smokeUnsupportedReason?.trim()
        || '已填写自定义启动命令覆盖，不支持直接作为受控 1 步冒烟执行；请关闭 1 步冒烟探测后走原训练路径',
    };
  }
  if (opts.profile?.supportsOneStepSmoke === false) {
    return {
      supported: false,
      reason: opts.profile.smokeUnsupportedReason?.trim()
        || opts.engine?.smokeUnsupportedReason?.trim()
        || opts.catalog?.smokeUnsupportedReason?.trim()
        || DEFAULT_SMOKE_UNSUPPORTED_REASON,
    };
  }
  if (opts.engine?.supportsOneStepSmoke === false) {
    return {
      supported: false,
      reason: opts.engine.smokeUnsupportedReason?.trim()
        || opts.catalog?.smokeUnsupportedReason?.trim()
        || DEFAULT_SMOKE_UNSUPPORTED_REASON,
    };
  }
  if (
    opts.engine?.supportsOneStepSmoke === undefined &&
    opts.profile?.supportsOneStepSmoke === undefined &&
    opts.catalog?.supportsOneStepSmoke === false
  ) {
    return {
      supported: false,
      reason: opts.catalog.smokeUnsupportedReason?.trim() || DEFAULT_SMOKE_UNSUPPORTED_REASON,
    };
  }
  return { supported: true };
}

export function findCatalogSmokeSupport(
  catalog: Pick<CatalogResponse, 'engines' | 'profiles' | 'supportsOneStepSmoke' | 'smokeUnsupportedReason'>,
  engineId: string,
  profileId: string,
  extraConfig?: Record<string, unknown> | null,
): SmokeSupportInfo & { engine: EngineCatalogItem | null; profile: (ModelProfile & { engineId?: string; supportsOneStepSmoke?: boolean; smokeUnsupportedReason?: string }) | null } {
  const engine = catalog.engines.find((e) => e.id === engineId) ?? null;
  const profile = profileId
    ? catalog.profiles.find((p) => p.id === profileId && p.engineId === engineId) ?? engine?.profiles.find((p) => p.id === profileId) ?? null
    : null;
  return { engine, profile, ...resolveSmokeSupportInfo({ engine, profile, catalog, extraConfig }) };
}

export function sanitizePreflightReason(raw?: string | null, fallback = '启动前预检未通过，请修复后重试'): string {
  if (typeof raw !== 'string') return fallback;
  const clean = raw.replace(ANSI_RE, '').replace(SECRET_RE, '[已脱敏]').trim();
  if (!clean) return fallback;
  const clip = (s: string) => { const f = s.replace(/\s+/g, ' ').trim(); return f.length > 140 ? `${f.slice(0, 139)}…` : f; };
  if (TRACE_RE.test(clean)) {
    const head = (clean.split(/Traceback\s*\(most recent call last\)/i)[0] ?? '').split(/\r?\n/).map((l) => l.trim()).find((l) => l.length >= 4 && !l.startsWith('File "'));
    if (head) return clip(head);
    if (/CUDA\s+out\s+of\s+memory|OutOfMemoryError/i.test(clean)) return '显存不足（CUDA OOM），建议开启低显存策略后重试';
    if (/ModuleNotFoundError|ImportError/i.test(clean)) return '训练环境缺少依赖模块，请检查引擎安装状态';
    return fallback;
  }
  const first = clean.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return first ? clip(first) : fallback;
}

const isPreflightReportLike = (v: unknown): v is TrainerPreflightReport =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v) && typeof (v as { ok?: unknown }).ok === 'boolean' && Array.isArray((v as { checks?: unknown }).checks));

export function extractPreflightReportFromError(err: unknown): TrainerPreflightReport | null {
  if (!err || typeof err !== 'object') return null;
  const rec = err as Record<string, unknown>;
  const payload = rec.payload && typeof rec.payload === 'object' ? (rec.payload as Record<string, unknown>) : null;
  for (const cand of [payload?.preflightReport, payload?.report, rec.preflightReport, rec.report, payload]) {
    if (isPreflightReportLike(cand)) return cand;
  }
  return null;
}

export function extractPreflightReportFromResponse(res: unknown): TrainerPreflightReport | null {
  if (!res || typeof res !== 'object') return null;
  const rec = res as Record<string, unknown>;
  for (const cand of [rec.report, rec.preflightReport, rec]) {
    if (isPreflightReportLike(cand)) return cand;
  }
  return null;
}

export function resolvePreflightBlockingSummary(report: TrainerPreflightReport | null): PreflightBlockingSummary | null {
  if (!report) return null;
  const blockingCheck = report.blockingCheck ?? report.checks.find((c) => !c.ok || c.severity === 'error') ?? null;
  if (report.ok && !blockingCheck) return null;
  const explicitAction = blockingCheck?.action ?? (blockingCheck?.id === 'smoke' ? report.smokeSummary?.action : undefined);
  const patch = explicitAction?.autoFixPatch ?? report.autoFixPatch;
  const hasPatch = Boolean(patch && Object.keys(patch).length > 0);
  let action: PreflightActionHint | null = null;
  if (explicitAction) {
    action = {
      ...explicitAction,
      label: explicitAction.label?.trim() || ACTION_LABELS[explicitAction.kind],
      route: explicitAction.route ?? ACTION_ROUTES[explicitAction.kind],
      ...(explicitAction.kind === 'apply_autofix' && hasPatch ? { autoFixPatch: patch } : {}),
    };
  } else if (blockingCheck?.id === 'token') {
    const kind: PreflightActionKind = /civitai/i.test(`${blockingCheck.detail} ${blockingCheck.code ?? ''}`) ? 'open_settings_civitai' : 'open_settings_hf';
    action = { kind, label: ACTION_LABELS[kind], route: '/settings' };
  } else if (blockingCheck?.id === 'dataset') {
    action = { kind: 'open_dataset', label: ACTION_LABELS.open_dataset, route: '/p/stelaxis.dataset-studio' };
  } else if (blockingCheck?.id === 'smoke' && (blockingCheck.code === 'SMOKE_UNSUPPORTED' || report.smokeSummary?.unsupported)) {
    action = { kind: 'disable_smoke', label: ACTION_LABELS.disable_smoke };
  } else if (hasPatch) {
    action = { kind: 'apply_autofix', label: ACTION_LABELS.apply_autofix, autoFixPatch: patch };
  } else if (blockingCheck?.id === 'vram' || blockingCheck?.id === 'smoke') {
    action = { kind: 'switch_gpu', label: ACTION_LABELS.switch_gpu };
  }
  return { reason: sanitizePreflightReason(blockingCheck?.detail), action, blockingCheck };
}
