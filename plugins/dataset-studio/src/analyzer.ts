import { invalidateOverview } from './albumOverview.js';
import { albumReader, summarize, type AlbumMedia } from './albumIndex.js';
import { analyzeDatasetDuplicates } from './dedupe.js';

export type AspectBucketLabel = '1:1' | '3:4' | '4:3' | '16:9' | '9:16' | 'other';

const buckets = [['1:1', 1], ['3:4', 3 / 4], ['4:3', 4 / 3], ['16:9', 16 / 9], ['9:16', 9 / 16]] as const;

export function classifyAspectBucket(width: number, height: number): AspectBucketLabel {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 'other';
  const ratio = width / height;
  let label: AspectBucketLabel = 'other', distance = 0.12;
  for (const [name, target] of buckets) {
    const relative = Math.abs(ratio - target) / target;
    if (relative <= 0.12 && (label === 'other' || relative < distance)) {
      label = name;
      distance = relative;
    }
  }
  return label;
}

type GalleryItem = AlbumMedia & { aspectBucket: AspectBucketLabel | null };
const reports = new WeakMap<AlbumMedia[], Promise<DatasetHealthReport>>();

function galleryItem(item: AlbumMedia): GalleryItem {
  return { ...item, aspectBucket: !item.corrupted && item.width && item.height
    ? classifyAspectBucket(item.width, item.height) : null };
}

async function buildReport(dir: string, entries: AlbumMedia[], truncatedByDepth: boolean) {
  const items = entries.map(galleryItem);
  const counts = new Map<AspectBucketLabel, number>();
  for (const { aspectBucket } of items) {
    if (aspectBucket) counts.set(aspectBucket, (counts.get(aspectBucket) ?? 0) + 1);
  }
  const labels: AspectBucketLabel[] = [...buckets.map(([label]) => label), 'other'];
  const aspectBuckets = labels.flatMap(label => {
    const count = counts.get(label);
    return count ? [{ label, count }] : [];
  }).sort((a, b) => b.count - a.count);
  const filenames = (match: (item: GalleryItem) => boolean) => items.filter(match).map(item => item.filename);
  const missingCaptionFiles = filenames(i => i.captionStatus === 'missing' || i.captionStatus === 'empty');
  const captionReadErrorFiles = filenames(i => i.captionStatus === 'read_error');
  const corruptedFiles = filenames(i => i.corrupted);
  const captionedCount = items.filter(i => i.captionStatus === 'ok').length;
  const summary = summarize(items);
  const { duplicateGroups } = await analyzeDatasetDuplicates(dir, { entries });
  return {
    ...summary,
    // Existing trainer integrations call this field totalImages. Count logical samples for all modalities.
    totalImages: summary.total, captionedCount, missingCaptionFiles, captionReadErrorFiles, corruptedFiles,
    emptyCaptionFiles: filenames(i => i.captionStatus === 'empty'),
    smallImageFiles: filenames(i => i.lowRes),
    unpairedFiles: filenames(i => Boolean(i.unpaired)),
    aspectBuckets, duplicateGroups, truncatedByDepth,
    readyForTraining: summary.total > 0 && !truncatedByDepth && !summary.unpaired &&
      !corruptedFiles.length && !missingCaptionFiles.length && !captionReadErrorFiles.length,
    captionCoverage: summary.total ? Math.round(captionedCount / summary.total * 10_000) / 10_000 : 0,
    analyzedAt: Date.now(),
  };
}

export type DatasetHealthReport = Awaited<ReturnType<typeof buildReport>>;

export async function getDatasetHealthCached(dir: string) {
  const { items, truncatedByDepth } = await albumReader.snapshot(dir);
  const existing = reports.get(items);
  if (existing) return { report: await existing, cached: true };
  const pending = buildReport(dir, items, truncatedByDepth);
  reports.set(items, pending);
  try {
    return { report: await pending, cached: false };
  } catch (error) {
    reports.delete(items);
    throw error;
  }
}

export async function getDatasetItemsFresh(dir: string) {
  return (await albumReader.snapshot(dir)).items.map(galleryItem);
}

export function invalidateDatasetHealthCache(dir?: string) {
  albumReader.invalidate(dir);
  invalidateOverview(dir);
}
