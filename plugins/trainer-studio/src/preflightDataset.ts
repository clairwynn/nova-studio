import type { DatasetProvider, DatasetRecord } from '@stelaxis/plugin-sdk';
import { mediaModality, modalityProblem } from './datasetModes.js';
import { readDatasetHealth, type DatasetHealthSummary } from './datasetHealth.js';
import type { PreflightActionHint, TrainerPreflightCheckItem } from './preflightTypes.js';

export const MAX_CORRUPT_IMAGE_RATIO = 0.20;
export const DEFAULT_DATASET_ROUTE = '/p/stelaxis.dataset-studio';

const DATASET_CHECK_LABEL = '数据集健康';
const DATASET_ACTION_LABEL = '前往检查数据集';

export type DatasetRecordWithMeta = DatasetRecord & {
  imageCount?: number;
  broken?: boolean;
};

export interface DatasetPreflightOptions {
  dataset?: DatasetRecordWithMeta | null;
  datasetProvider?: DatasetProvider | null;
  datasetId?: string;
  health?: DatasetHealthSummary | null;
  datasetRoute?: string;
  maxCorruptRatio?: number;
}

function buildOpenDatasetAction(route?: string): PreflightActionHint {
  const safeRoute =
    route && route.startsWith('/') && !route.startsWith('//') && !route.includes('..')
      ? route
      : DEFAULT_DATASET_ROUTE;
  return { kind: 'open_dataset', label: DATASET_ACTION_LABEL, route: safeRoute };
}

function toNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function formatRatioPercent(ratio: number, exceededThreshold?: number): string {
  const pct = ratio * 100;
  const rounded1 = Math.round(pct * 10) / 10;
  if (exceededThreshold !== undefined && ratio > exceededThreshold && rounded1 <= exceededThreshold * 100) {
    return `${(Math.ceil(pct * 100) / 100).toFixed(2)}%`;
  }
  return Number.isInteger(rounded1) ? `${rounded1}%` : `${rounded1.toFixed(1)}%`;
}

function makeCheck(
  severity: TrainerPreflightCheckItem['severity'],
  code: string,
  detail: string,
  metrics: Record<string, number | string | boolean>,
  action?: PreflightActionHint,
): TrainerPreflightCheckItem {
  return {
    id: 'dataset',
    phase: 'pre_acquire',
    label: DATASET_CHECK_LABEL,
    ok: severity !== 'error',
    severity,
    code,
    detail,
    ...(action ? { action } : {}),
    metrics,
  };
}

export function evaluateDatasetHealthCheck(opts: {
  datasetName: string;
  health: DatasetHealthSummary;
  datasetRoute?: string;
  maxCorruptRatio?: number;
}): TrainerPreflightCheckItem {
  const maxCorruptRatio =
    typeof opts.maxCorruptRatio === 'number' && Number.isFinite(opts.maxCorruptRatio) &&
    opts.maxCorruptRatio >= 0 && opts.maxCorruptRatio <= 1
      ? opts.maxCorruptRatio
      : MAX_CORRUPT_IMAGE_RATIO;
  const action = buildOpenDatasetAction(opts.datasetRoute);
  const { health, datasetName } = opts;

  // Providers keep totalImages for compatibility. It counts logical samples, including corrupt samples.
  const totalImages = toNonNegativeInt(health.totalImages);
  const corruptedCount = toNonNegativeInt(health.corruptedCount);
  const totalScanned = Math.max(totalImages, corruptedCount);
  const validImages = Math.max(0, totalImages - corruptedCount);
  const corruptRatio = totalScanned > 0 ? corruptedCount / totalScanned : 0;
  const captionedCount = toNonNegativeInt(health.captionedCount);
  const missingCaptionCount = toNonNegativeInt(health.missingCaptionCount);
  const emptyCaptionCount = toNonNegativeInt(health.emptyCaptionCount);
  const captionReadErrorCount = toNonNegativeInt(health.captionReadErrorCount);
  const smallImageCount = toNonNegativeInt(health.smallImageCount);

  const metrics: Record<string, number | string | boolean> = {
    totalImages: totalScanned,
    validImages,
    corruptedCount,
    corruptRatio: Math.round(corruptRatio * 10_000) / 10_000,
    captionedCount,
    missingCaptionCount,
    emptyCaptionCount,
    captionReadErrorCount,
    smallImageCount,
    unpairedCount:health.unpairedCount??0,truncatedByDepth:health.truncatedByDepth===true,
    ...(health.modality?{modality:health.modality}:{}),
  };

  if (health.truncatedByDepth||health.unpairedCount) {
    const detail=health.truncatedByDepth?'数据集目录深度超过体检范围':'含 '+health.unpairedCount+' 个未配对素材';
    return makeCheck('error',health.truncatedByDepth?'DATASET_SCAN_INCOMPLETE':'DATASET_UNPAIRED',detail,metrics,action);
  }

  const mismatch=modalityProblem(health.modality);
  if(mismatch)return makeCheck('error','DATASET_MODALITY_UNSUPPORTED',mismatch,metrics,action);

  if (validImages <= 0) {
    const detail = corruptedCount > 0
      ? `数据集「${datasetName}」没有有效样本（共 ${totalScanned} 项且全部损坏）`
      : `数据集「${datasetName}」没有有效样本`;
    return makeCheck('error', 'DATASET_EMPTY', detail, metrics, action);
  }

  if (corruptRatio > maxCorruptRatio) {
    const ratioText = formatRatioPercent(corruptRatio, maxCorruptRatio);
    const limitText = formatRatioPercent(maxCorruptRatio);
    const detail = `数据集「${datasetName}」损坏样本占比 ${ratioText}（${corruptedCount}/${totalScanned}），超过 ${limitText} 阈值`;
    return makeCheck('error', 'DATASET_CORRUPT_RATIO_EXCEEDED', detail, metrics, action);
  }

  const warningParts: string[] = [];
  if (corruptedCount > 0) {
    warningParts.push(`损坏样本 ${corruptedCount}/${totalScanned} 项（${formatRatioPercent(corruptRatio)}）`);
  }
  const missingOnlyCount = Math.max(0, missingCaptionCount - emptyCaptionCount);
  if (missingOnlyCount > 0) warningParts.push(`缺少 .txt 标注 ${missingOnlyCount} 项`);
  if (emptyCaptionCount > 0) warningParts.push(`空标注 ${emptyCaptionCount} 项`);
  if (captionReadErrorCount > 0) warningParts.push(`标注读取失败 ${captionReadErrorCount} 项`);
  if (smallImageCount > 0) warningParts.push(`短边 < 512px 小图 ${smallImageCount} 张`);

  if(health.readyForTraining===false&&!warningParts.length){
    return makeCheck('error','DATASET_NOT_READY','数据集插件报告素材尚不可训练',metrics,action);
  }
  if (warningParts.length > 0) {
    const detail = `数据集「${datasetName}」含 ${validImages} 项有效样本，存在${warningParts.join('、')}`;
    return makeCheck('warning', 'DATASET_WARNINGS', detail, metrics, action);
  }

  return makeCheck('ok', 'DATASET_OK', `数据集「${datasetName}」健康（${validImages} 项有效样本，标注完整）`, metrics);
}

export async function checkDatasetPreflight(
  opts: DatasetPreflightOptions,
): Promise<TrainerPreflightCheckItem> {
  const action = buildOpenDatasetAction(opts.datasetRoute);
  const trimmedId = opts.datasetId?.trim() ?? '';
  let dataset: DatasetRecordWithMeta | null = opts.dataset ?? null;

  if (!dataset && opts.datasetProvider && trimmedId) {
    dataset = await opts.datasetProvider.getDataset(trimmedId).catch(() => null);
  }

  if (!dataset) {
    const detail = trimmedId
      ? `找不到数据集「${trimmedId}」，请检查数据集是否存在后再启动`
      : '尚未选择可用数据集，请先导入或选择数据集后再启动';
    return makeCheck('error', 'DATASET_NOT_FOUND', detail, { totalImages: 0, validImages: 0, corruptedCount: 0 }, action);
  }

  if (dataset.broken) {
    const detail = `数据集「${dataset.name}」的源目录链接已失效，请重新导入后再训练`;
    return makeCheck('error', 'DATASET_BROKEN', detail, { totalImages: 0, validImages: 0, corruptedCount: 0 }, action);
  }

  const health = opts.health !== undefined
    ? opts.health
    : opts.datasetProvider
      ? await readDatasetHealth(opts.datasetProvider, dataset.id)
      : null;

  let modality=health?.modality;
  if(!modality&&opts.datasetProvider?.listMedia){
    try{modality=mediaModality(await opts.datasetProvider.listMedia(dataset.id));}catch{}
  }
  if (health) {
    return evaluateDatasetHealthCheck({
      datasetName: dataset.name,
      health:{...health,modality},
      datasetRoute: opts.datasetRoute,
      maxCorruptRatio: opts.maxCorruptRatio,
    });
  }

  const mismatch=modalityProblem(modality);
  if(mismatch)return makeCheck('error','DATASET_MODALITY_UNSUPPORTED',mismatch,{modality:modality??''},action);
  const fileCount = toNonNegativeInt(dataset.fileCount);
  const hasImageCount = typeof dataset.imageCount === 'number' && Number.isFinite(dataset.imageCount);
  const imageCount = hasImageCount ? toNonNegativeInt(dataset.imageCount) : null;

  if (fileCount <= 0 || (imageCount !== null && imageCount <= 0)) {
    const detail = `数据集「${dataset.name}」没有有效样本`;
    return makeCheck('error', 'DATASET_EMPTY', detail, { totalImages: 0, validImages: 0, corruptedCount: 0, fileCount }, action);
  }

  const fallbackCount = imageCount ?? fileCount;
  const detail = `数据集「${dataset.name}」含 ${fallbackCount} 个文件，未获取到详细健康度报告（跳过坏图与标注核验）`;
  return makeCheck(
    'warning',
    'DATASET_HEALTH_UNAVAILABLE',
    detail,
    { totalImages: fallbackCount, validImages: fallbackCount, corruptedCount: 0, fileCount },
    action,
  );
}
