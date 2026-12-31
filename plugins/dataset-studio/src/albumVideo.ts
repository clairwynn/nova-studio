import fs from 'node:fs';
import { mediaFile } from './albumPaths.js';
import type { WalkedImageFile } from './utils.js';
import type { AlbumMedia } from './albumIndex.js';

// Hot reload changes the entry URL. Keep the decoder module once per runtime, never a source or an open file.
const decoderKey = Symbol.for('stelaxis.dataset-studio.mediabunny@1.66.8');
type Decoder = Pick<typeof import('mediabunny'), 'FilePathSource' | 'Input' | 'MP4' | 'WEBM' | 'QTFF'>;

function videoDecoder() {
  const environment = globalThis as typeof globalThis & { [decoderKey]?: Promise<Decoder> };
  return environment[decoderKey] ??= import('mediabunny').then(({ FilePathSource, Input, MP4, WEBM, QTFF }) =>
    ({ FilePathSource, Input, MP4, WEBM, QTFF })).catch((error: unknown) => {
      delete environment[decoderKey];
      throw error;
    });
}

export async function videoMetadata(filename:string) {
  const { FilePathSource, Input, MP4, WEBM, QTFF } = await videoDecoder();
  const input = new Input({ formats: [MP4, WEBM, QTFF], source: new FilePathSource(filename, { maxCacheSize: 2 ** 20 }) });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('无视频轨道');
    const duration = await input.getDurationFromMetadata(undefined, { skipLiveWait: true }) ??
      await input.computeDuration(undefined, { skipLiveWait: true });
    const [width, height] = await Promise.all([track.getDisplayWidth(), track.getDisplayHeight()]);
    if (!Number.isFinite(duration) || duration <= 0 || !(width > 0 && height > 0)) throw new Error('视频信息无效');
    return { width, height, duration, lowRes: Math.min(width, height) < 512 };
  } finally { input.dispose(); }
}

export async function inspectVideoMedia(
  root: string,
  f: WalkedImageFile,
  cap: string,
  hydrate: (root: string, row: AlbumMedia) => AlbumMedia,
): Promise<AlbumMedia> {
  const item = hydrate(root, {
    filename: f.filename, captionFile: cap, captionReadFile: cap, caption: '',
    captionStatus: 'missing', hasCaption: false, hasCaptionFile: false, captionEditable: false, revision: '',
    kind: 'video', size: f.size, width: null, height: null, lowRes: false, corrupted: false, transparent: false,
    format: 'unknown', components: [],
  });
  if (item.corrupted) return item;
  try { Object.assign(item,await videoMetadata(f.fullPath)); }
  catch { item.corrupted = true; }
  if (!item.corrupted && item.duration) {
    try {
      const file = mediaFile(root, f.filename + '.clip.json');
      const stat = await fs.promises.lstat(file).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return undefined; throw e; });
      if (stat) {
        if (stat.size > 2048) throw new Error('体积');
        const data: unknown = JSON.parse(await fs.promises.readFile(file, 'utf8'));
        if (!data || typeof data !== 'object' || !('start' in data) || !('end' in data) ||
          typeof data.start !== 'number' || typeof data.end !== 'number' || !Number.isFinite(data.start) ||
          !Number.isFinite(data.end) || data.start < 0 || data.start >= data.end || data.end > item.duration) throw new Error('区间');
        item.range = { start: data.start, end: data.end };
      }
    } catch { item.rangeError = '片段记录无效，可重新选取片段'; }
  }
  return item;
}
