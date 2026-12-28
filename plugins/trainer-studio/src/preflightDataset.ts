import type { DatasetProvider, DatasetRecord } from '@stelaxis/plugin-sdk';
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

  // dataset-studio 的 totalImages 为扫描图片总数（已含 corruptedFiles），有效图 = totalImages - corruptedCount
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
  };

  if (validImages <= 0) {
    const detail = corruptedCount > 0
      ? `数据集「${datasetName}」没有有效图片（共 ${totalScanned} 张且全部损坏），请清理损坏图片后再训练`
      : `数据集「${datasetName}」没有有效图片（0 张），请导入有效图片后再训练`;
    return makeCheck('error', 'DATASET_EMPTY', detail, metrics, action);
  }

  if (corruptRatio > maxCorruptRatio) {
    const ratioText = formatRatioPercent(corruptRatio, maxCorruptRatio);
    const limitText = formatRatioPercent(maxCorruptRatio);
    const detail = `数据集「${datasetName}」损坏图片占比 ${ratioText}（${corruptedCount}/${totalScanned}），超过 ${limitText} 阈值，请先清理损坏图片`;
    return makeCheck('error', 'DATASET_CORRUPT_RATIO_EXCEEDED', detail, metrics, action);
  }

  const warningParts: string[] = [];
  if (corruptedCount > 0) {
    warningParts.push(`损坏图片 ${corruptedCount}/${totalScanned} 张（${formatRatioPercent(corruptRatio)}）`);
  }
  const missingOnlyCount = Math.max(0, missingCaptionCount - emptyCaptionCount);
  if (missingOnlyCount > 0) warningParts.push(`缺少 .txt 标注 ${missingOnlyCount} 张`);
  if (emptyCaptionCount > 0) warningParts.push(`空标注 ${emptyCaptionCount} 张`);
  if (captionReadErrorCount > 0) warningParts.push(`标注读取失败 ${captionReadErrorCount} 张`);
  if (smallImageCount > 0) warningParts.push(`短边 < 512px 小图 ${smallImageCount} 张`);

  if (warningParts.length > 0) {
    const detail = `数据集「${datasetName}」含 ${validImages} 张有效图片，存在${warningParts.join('、')}，可继续训练但建议先整理`;
    return makeCheck('warning', 'DATASET_WARNINGS', detail, metrics, action);
  }

  return makeCheck('ok', 'DATASET_OK', `数据集「${datasetName}」健康（${validImages} 张有效图片，标注完整）`, metrics);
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

  if (health) {
    return evaluateDatasetHealthCheck({
      datasetName: dataset.name,
      health,
      datasetRoute: opts.datasetRoute,
      maxCorruptRatio: opts.maxCorruptRatio,
    });
  }

  const fileCount = toNonNegativeInt(dataset.fileCount);
  const hasImageCount = typeof dataset.imageCount === 'number' && Number.isFinite(dataset.imageCount);
  const imageCount = hasImageCount ? toNonNegativeInt(dataset.imageCount) : null;

  if (fileCount <= 0 || (imageCount !== null && imageCount <= 0)) {
    const detail = `数据集「${dataset.name}」没有有效图片（0 张），请导入有效图片后再训练`;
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
