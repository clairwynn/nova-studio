import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import type { StelaxisEvent, PluginContext, PluginRouteDefinition } from '@stelaxis/plugin-sdk';
import {
  classifyAspectBucket,
  getDatasetHealthCached,
  invalidateDatasetHealthCache,
  type DatasetHealthReport,
} from '../src/analyzer.js';
import {
  CaptionBatchPayloadSchema,
  createCaptionUndoStore,
  runCaptionBatch,
  transformCaptionTokens,
  undoLastCaptionBatch,
} from '../src/captionBatch.js';
import { analyzeDatasetDuplicates } from '../src/dedupe.js';
import { crc32, inspectImageBuffer, inspectImageFile } from '../src/imageHeader.js';
import pluginDefault from '../src/server.js';
import {
  isPathContainedReal,
  resolveSafeChildPath,
  resolveSingleSegmentChild,
  safeDeleteDatasetDir,
  sanitizeDatasetName,
  UnsafeCaptionPathError,
  validateArchiveEntryPath,
  walkDatasetFiles,
  writeCaptionAtomically,
} from '../src/utils.js';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const tmpDirs: string[] = [];

function makeTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-ds-test-'));
  tmpDirs.push(d);
  return d;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makePng(
  width: number,
  height: number,
  opts: {
    pixelFn?: (x: number, y: number) => [number, number, number];
    extraText?: { key: string; value: string };
    corruptCrc?: boolean;
    overrideW?: number;
    overrideH?: number;
  } = {},
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(opts.overrideW ?? width, 0);
  ihdr.writeUInt32BE(opts.overrideH ?? height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const ihdrChunk = pngChunk('IHDR', ihdr);
  if (opts.corruptCrc) ihdrChunk[ihdrChunk.length - 1] = (ihdrChunk[ihdrChunk.length - 1] ?? 0) ^ 0xff;
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  const pxFn = opts.pixelFn ?? (() => [90, 140, 210] as [number, number, number]);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pxFn(x, y);
      raw[row + 1 + x * 3] = r & 0xff;
      raw[row + 2 + x * 3] = g & 0xff;
      raw[row + 3 + x * 3] = b & 0xff;
    }
  }
  const chunks: Buffer[] = [PNG_SIG, ihdrChunk];
  if (opts.extraText) {
    chunks.push(pngChunk('tEXt', Buffer.from(`${opts.extraText.key}\0${opts.extraText.value}`, 'latin1')));
  }
  chunks.push(pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })));
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function makeJpegHeader(width: number, height: number): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const sof0 = Buffer.alloc(19);
  sof0[0] = 0xff; sof0[1] = 0xc0; sof0.writeUInt16BE(17, 2); sof0[4] = 8;
  sof0.writeUInt16BE(height, 5); sof0.writeUInt16BE(width, 7); sof0[9] = 3;
  sof0[10] = 1; sof0[11] = 0x22; sof0[13] = 2; sof0[14] = 0x11; sof0[15] = 1; sof0[16] = 3; sof0[17] = 0x11; sof0[18] = 1;
  return Buffer.concat([soi, app0, sof0, Buffer.from([0xff, 0xd9])]);
}

function makeWebpVp8x(width: number, height: number): Buffer {
  const payload = Buffer.alloc(10);
  const w = width - 1;
  const h = height - 1;
  payload[4] = w & 0xff; payload[5] = (w >> 8) & 0xff; payload[6] = (w >> 16) & 0xff;
  payload[7] = h & 0xff; payload[8] = (h >> 8) & 0xff; payload[9] = (h >> 16) & 0xff;
  const vp8x = Buffer.alloc(8);
  vp8x.write('VP8X', 0, 'ascii'); vp8x.writeUInt32LE(payload.length, 4);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii'); riff.writeUInt32LE(4 + vp8x.length + payload.length, 4); riff.write('WEBP', 8, 'ascii');
  return Buffer.concat([riff, vp8x, payload]);
}

function makeWebpVp8l(width: number, height: number): Buffer {
  const payload = Buffer.alloc(5);
  payload[0] = 0x2f;
  payload.writeUInt32LE((((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)) >>> 0, 1);
  const vp8l = Buffer.alloc(8);
  vp8l.write('VP8L', 0, 'ascii'); vp8l.writeUInt32LE(payload.length, 4);
  const padded = Buffer.concat([payload, Buffer.from([0x00])]);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii'); riff.writeUInt32LE(4 + vp8l.length + padded.length, 4); riff.write('WEBP', 8, 'ascii');
  return Buffer.concat([riff, vp8l, padded]);
}

afterEach(() => {
  invalidateDatasetHealthCache();
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('dataset-studio safety & NTFS junction invariants', () => {
  it('blocks Zip-Slip, absolute paths, Windows-illegal chars, and reserved device names', () => {
    const dest = makeTmp();
    expect(() => validateArchiveEntryPath(dest, '../evil.txt')).toThrow(/越权上级目录/);
    expect(() => validateArchiveEntryPath(dest, '/etc/passwd')).toThrow(/绝对路径/);
    expect(() => validateArchiveEntryPath(dest, 'C:\\Windows\\win.ini')).toThrow(/绝对路径/);
    expect(() => validateArchiveEntryPath(dest, 'sub/CON.txt')).toThrow(/保留文件名/);
    expect(() => validateArchiveEntryPath(dest, 'NUL')).toThrow(/保留文件名/);
    expect(() => validateArchiveEntryPath(dest, 'bad:stream.png')).toThrow(/非法字符/);
    expect(() => validateArchiveEntryPath(dest, 'wild*card.png')).toThrow(/非法字符/);
    expect(validateArchiveEntryPath(dest, '角色A/001.png')).toBe(path.resolve(dest, '角色A', '001.png'));
  });

  it('enforces single-segment child paths on dataset routes', () => {
    const root = makeTmp();
    expect(resolveSingleSegmentChild(root, 'valid_ds')).toBe(path.resolve(root, 'valid_ds'));
    expect(resolveSingleSegmentChild(root, 'a/b')).toBeNull();
    expect(resolveSingleSegmentChild(root, 'a\\b')).toBeNull();
    expect(resolveSingleSegmentChild(root, '..')).toBeNull();
    expect(resolveSingleSegmentChild(root, 'CON')).toBeNull();
    expect(resolveSingleSegmentChild(root, 'bad:name')).toBeNull();
  });

  it('rejects reserved names in sanitizeDatasetName', () => {
    expect(sanitizeDatasetName('CON')).toBe('');
    expect(sanitizeDatasetName('..')).toBe('');
    expect(sanitizeDatasetName('Anima 风格_v1')).toBe('Anima_风格_v1');
  });

  it('unlinks junction without deleting files inside original source folder', () => {
    const root = makeTmp();
    const src = path.join(root, 'source-photos');
    fs.mkdirSync(src, { recursive: true });
    const marker = path.join(src, 'keep-me.txt');
    fs.writeFileSync(marker, 'precious-data');
    const link = path.join(root, 'linked-dataset');
    fs.symlinkSync(src, link, process.platform === 'win32' ? 'junction' : 'dir');
    expect(safeDeleteDatasetDir(link)).toBe('unlinked');
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.readFileSync(marker, 'utf8')).toBe('precious-data');
  });

  it('blocks traversal variants and symlinked directory/caption escapes', () => {
    const base = makeTmp();
    const dsDir = path.join(base, 'ds');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(dsDir, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const secretImg = path.join(outside, 'secret.png');
    const secretTxt = path.join(outside, 'secret.txt');
    fs.writeFileSync(secretImg, makePng(64, 64));
    fs.writeFileSync(secretTxt, 'do-not-touch', 'utf8');

    for (const bad of ['../escape.png', '..\\escape.txt', 'sub/../../escape.png', 'dir/..\\..\\secret.txt', '/etc/passwd', 'C:\\Windows\\win.ini', 'a\0b.png', '..']) {
      expect(resolveSafeChildPath(dsDir, bad)).toBeNull();
    }
    const escDir = path.join(dsDir, 'esc_dir');
    fs.symlinkSync(outside, escDir, process.platform === 'win32' ? 'junction' : 'dir');
    expect(isPathContainedReal(dsDir, path.join(escDir, 'secret.png'))).toBe(false);
    expect(() => writeCaptionAtomically(dsDir, path.join(escDir, 'secret.txt'), 'hacked')).toThrow(UnsafeCaptionPathError);
    expect(fs.readFileSync(secretTxt, 'utf8')).toBe('do-not-touch');

    const imgInDs = path.join(dsDir, 'ok.png');
    fs.writeFileSync(imgInDs, makePng(64, 64));
    const capLink = path.join(dsDir, 'ok.txt');
    let fileLinkCreated = false;
    try {
      fs.symlinkSync(secretTxt, capLink, 'file');
      fileLinkCreated = true;
    } catch {
      fileLinkCreated = false;
    }
    if (fileLinkCreated) {
      expect(() => writeCaptionAtomically(dsDir, capLink, 'hacked')).toThrow(UnsafeCaptionPathError);
      const dry = runCaptionBatch(dsDir, { action: 'prepend_trigger', triggerWord: 'stelaxis', dryRun: true });
      expect(dry.skippedUnsafeFiles).toContain('ok.png');
      expect(() => runCaptionBatch(dsDir, { action: 'prepend_trigger', triggerWord: 'stelaxis', dryRun: false })).toThrow(UnsafeCaptionPathError);
      expect(fs.readFileSync(secretTxt, 'utf8')).toBe('do-not-touch');
    }
  });
});

describe('imageHeader & analyzer (PNG/JPEG/WebP, corrupt, buckets, captions, cache)', () => {
  it('parses valid PNG, JPEG(SOF0), WebP(VP8X/VP8L) headers and rejects all 9 corrupt variants', () => {
    const dir = makeTmp();
    const validPng = makePng(512, 512);
    expect(inspectImageBuffer(validPng)).toEqual({ ok: true, format: 'png', width: 512, height: 512 });
    expect(inspectImageBuffer(makeJpegHeader(640, 480))).toEqual({ ok: true, format: 'jpeg', width: 640, height: 480 });
    expect(inspectImageBuffer(makeWebpVp8x(512, 512))).toEqual({ ok: true, format: 'webp', width: 512, height: 512 });
    expect(inspectImageBuffer(makeWebpVp8l(400, 400))).toEqual({ ok: true, format: 'webp', width: 400, height: 400 });

    const corrupted: [string, Buffer][] = [
      ['trunc_png_sig.png', PNG_SIG.subarray(0, 4)],
      ['trunc_png_ihdr.png', validPng.subarray(0, 12)],
      ['corrupt_png_zero_dim.png', makePng(1, 1, { overrideW: 0, overrideH: 0 })],
      ['corrupt_png_bad_crc.png', makePng(64, 64, { corruptCrc: true })],
      ['trunc_jpeg_soi.jpg', Buffer.from([0xff, 0xd8])],
      ['corrupt_jpeg_no_sof.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xd9])],
      ['corrupt_webp_trunc.webp', Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8X', 'latin1')],
      ['spoofed_text.png', Buffer.from('not an image at all\n', 'utf8')],
      ['empty_zero.png', Buffer.alloc(0)],
    ];
    for (const [name, buf] of corrupted) {
      const full = path.join(dir, name);
      fs.writeFileSync(full, buf);
      expect(inspectImageFile(full).ok, name).toBe(false);
    }
  });

  it('classifies aspect buckets, distinguishes missing/empty/whitespace captions, walks depth-5, and caches by signature', async () => {
    expect(classifyAspectBucket(512, 512)).toBe('1:1');
    expect(classifyAspectBucket(768, 1024)).toBe('3:4');
    expect(classifyAspectBucket(1024, 768)).toBe('4:3');
    expect(classifyAspectBucket(1280, 720)).toBe('16:9');
    expect(classifyAspectBucket(720, 1280)).toBe('9:16');

    const dir = makeTmp();
    fs.writeFileSync(path.join(dir, 'sq_512.png'), makePng(512, 512));
    fs.writeFileSync(path.join(dir, 'sq_512.txt'), '1girl, studio lighting', 'utf8');
    fs.writeFileSync(path.join(dir, 'missing_768x1024.png'), makePng(768, 1024));
    fs.writeFileSync(path.join(dir, 'empty_1024x768.png'), makePng(1024, 768));
    fs.writeFileSync(path.join(dir, 'empty_1024x768.txt'), '', 'utf8');
    fs.writeFileSync(path.join(dir, 'ws_1280x720.png'), makePng(1280, 720));
    fs.writeFileSync(path.join(dir, 'ws_1280x720.txt'), '   \r\n\t  ', 'utf8');
    fs.writeFileSync(path.join(dir, 'small_256.png'), makePng(256, 256));
    fs.writeFileSync(path.join(dir, 'small_256.txt'), 'tiny icon', 'utf8');
    fs.writeFileSync(path.join(dir, 'bad.png'), Buffer.from('corrupt-bytes', 'utf8'));
    fs.writeFileSync(path.join(dir, 'bad.txt'), 'broken', 'utf8');
    const deep = path.join(dir, 'd1', 'd2', 'd3', 'd4', 'd5');
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, 'too_deep.png'), makePng(512, 512));
    fs.writeFileSync(path.join(deep, 'too_deep.txt'), 'deep image', 'utf8');

    const walked = walkDatasetFiles(dir);
    expect(walked.truncatedByDepth).toBe(false);
    expect(walked.images.some((i) => i.filename.endsWith('too_deep.png'))).toBe(true);

    const first = await getDatasetHealthCached(dir);
    expect(first.cached).toBe(false);
    expect(first.report.totalImages).toBe(7);
    expect(first.report.captionedCount).toBe(4);
    expect(first.report.missingCaptionFiles.sort()).toEqual(['empty_1024x768.png', 'missing_768x1024.png', 'ws_1280x720.png']);
    expect(first.report.emptyCaptionFiles.sort()).toEqual(['empty_1024x768.png', 'ws_1280x720.png']);
    expect(first.report.corruptedFiles).toEqual(['bad.png']);
    expect(first.report.smallImageFiles).toEqual(['small_256.png']);
    expect(first.report.readyForTraining).toBe(false);
    expect(first.report.aspectBuckets[0]?.label).toBe('1:1');

    expect((await getDatasetHealthCached(dir)).cached).toBe(true);
    invalidateDatasetHealthCache(dir);
    expect((await getDatasetHealthCached(dir)).cached).toBe(false);
  });
});

describe('captionBatch (validation, dedup, exact replace, dryRun, undo)', () => {
  it('validates payloads and prevents duplicate injection & substring corruption', () => {
    expect(CaptionBatchPayloadSchema.safeParse({ action: 'invalid' }).success).toBe(false);
    expect(CaptionBatchPayloadSchema.safeParse({ action: 'prepend_trigger', triggerWord: '   ' }).success).toBe(false);
    expect(CaptionBatchPayloadSchema.safeParse({ action: 'replace', find: '' }).success).toBe(false);
    expect(CaptionBatchPayloadSchema.safeParse({ action: 'prepend_trigger', triggerWord: 'x', extra: 1 }).success).toBe(false);

    expect(transformCaptionTokens('1girl, stelaxis_style, studio, stelaxis_style', { action: 'prepend_trigger', triggerWord: 'stelaxis_style' }).text)
      .toBe('stelaxis_style, 1girl, studio');
    expect(transformCaptionTokens('stelaxis_style，blue sky, BLUE SKY, white dress', { action: 'prepend_trigger', triggerWord: 'stelaxis_style' }).text)
      .toBe('stelaxis_style, blue sky, white dress');
    expect(transformCaptionTokens('clean_tag, warm light', { action: 'append_trigger', triggerWord: 'end_tag' }).text)
      .toBe('clean_tag, warm light, end_tag');
    const subRes = transformCaptionTokens('old_style_prefix, portrait, old_tag_v2, outdoor', { action: 'replace', find: 'old_tag', replaceWith: 'new_tag' });
    expect(subRes.changed).toBe(false);
    expect(subRes.text).toBe('old_style_prefix, portrait, old_tag_v2, outdoor');
    expect(transformCaptionTokens(null, { action: 'create_missing', triggerWord: 'stelaxis_style' }).text).toBe('stelaxis_style');
  });

  it('previews at most 5 diffs with zero disk writes on dryRun, applies idempotently, and restores via undo snapshot', () => {
    const dir = makeTmp();
    for (let i = 1; i <= 7; i++) {
      fs.writeFileSync(path.join(dir, `img_${i}.png`), makePng(64, 64, { pixelFn: () => [i * 20, 80, 120] }));
      if (i <= 6) fs.writeFileSync(path.join(dir, `img_${i}.txt`), `tag_${i}`, 'utf8');
    }
    const undo = createCaptionUndoStore();
    const dry = runCaptionBatch(dir, { action: 'prepend_trigger', triggerWord: 'stelaxis_style', dryRun: true }, undo);
    expect(dry.affectedCount).toBe(7);
    expect(dry.previews.length).toBe(5);
    expect(fs.readFileSync(path.join(dir, 'img_1.txt'), 'utf8')).toBe('tag_1');
    expect(fs.existsSync(path.join(dir, 'img_7.txt'))).toBe(false);

    const applied = runCaptionBatch(dir, { action: 'prepend_trigger', triggerWord: 'stelaxis_style', dryRun: false }, undo);
    expect(applied.affectedCount).toBe(7);
    expect(applied.undoAvailable).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'img_1.txt'), 'utf8')).toBe('stelaxis_style, tag_1');
    expect(fs.readFileSync(path.join(dir, 'img_7.txt'), 'utf8')).toBe('stelaxis_style');

    const second = runCaptionBatch(dir, { action: 'prepend_trigger', triggerWord: 'stelaxis_style', dryRun: false }, undo);
    expect(second.affectedCount).toBe(0);

    const restored = undoLastCaptionBatch(dir, undo);
    expect(restored?.restoredCount).toBe(7);
    expect(fs.readFileSync(path.join(dir, 'img_1.txt'), 'utf8')).toBe('tag_1');
    expect(fs.existsSync(path.join(dir, 'img_7.txt'))).toBe(false);
    expect(undoLastCaptionBatch(dir, undo)).toBeNull();
  });
});

describe('dedupe (exact SHA-256 + near-duplicate grouping)', () => {
  it('groups exact duplicates, metadata-variant, and 1px-tweaked PNGs without merging distinct control', async () => {
    const dir = makeTmp();
    const grad = (x: number, y: number): [number, number, number] => [x * 4, y * 4, (x + y) * 2];
    const base = makePng(64, 64, { pixelFn: grad });
    fs.writeFileSync(path.join(dir, 'dup_exact_a.png'), base);
    fs.writeFileSync(path.join(dir, 'dup_exact_b.png'), base);
    fs.writeFileSync(path.join(dir, 'near_meta_copy.png'), makePng(64, 64, { pixelFn: grad, extraText: { key: 'Software', value: 'StelaxisTest' } }));
    fs.writeFileSync(path.join(dir, 'near_1px_tweaked.png'), makePng(64, 64, { pixelFn: (x, y) => (x === 10 && y === 10 ? [41, 40, 40] : grad(x, y)) }));
    fs.writeFileSync(path.join(dir, 'distinct_control.png'), makePng(64, 64, { pixelFn: (_x, y) => (y % 8 < 4 ? [250, 20, 20] : [10, 10, 250]) }));

    const exactOnly = await analyzeDatasetDuplicates(dir, { includeNear: false });
    expect(exactOnly.exactGroups).toEqual([['dup_exact_a.png', 'dup_exact_b.png']]);
    expect(exactOnly.nearGroups).toEqual([]);

    const full = await analyzeDatasetDuplicates(dir, { includeNear: true });
    expect(full.exactGroups).toEqual([['dup_exact_a.png', 'dup_exact_b.png']]);
    expect(full.nearGroups.length).toBe(1);
    expect(full.nearGroups[0]).toEqual(['dup_exact_a.png', 'dup_exact_b.png', 'near_1px_tweaked.png', 'near_meta_copy.png']);
    expect(full.duplicateGroups.flat()).not.toContain('distinct_control.png');
  });
});

describe('dataset-studio server routes & DatasetProvider.getDatasetHealth', () => {
  it('exposes cached health, batch/undo, dedupe, and ready-for-train event', async () => {
    const appData = makeTmp();
    const dsDir = path.join(appData, 'datasets', 'demo_ds');
    fs.mkdirSync(dsDir, { recursive: true });
    fs.writeFileSync(path.join(dsDir, 'a.png'), makePng(512, 512));
    fs.writeFileSync(path.join(dsDir, 'a.txt'), 'portrait', 'utf8');

    const routes = new Map<string, PluginRouteDefinition>();
    const emitted: StelaxisEvent[] = [];
    let getHealth: ((id: string) => Promise<DatasetHealthReport | null>) | null = null;
    const ctx = {
      pluginId: 'stelaxis.dataset-studio',
      manifest: {} as PluginContext['manifest'],
      rootDir: appData,
      dataDir: path.join(appData, 'data'),
      appDataRoot: appData,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      events: { emit: (ev: StelaxisEvent) => { emitted.push(ev); }, on: () => ({ dispose: () => {} }) },
      settings: { getAll: () => ({}), get: <T,>(_k: string, fb?: T) => fb as T, set: () => {}, getCore: <T,>(_k: string, fb?: T) => fb as T },
      registry: {
        listResourceRefs: async () => [],
        registerDatasetProvider: (p: { getDatasetHealth?: (id: string) => Promise<DatasetHealthReport | null> }) => {
          getHealth = p.getDatasetHealth ?? null;
          return { dispose: () => {} };
        },
      } as unknown as PluginContext['registry'],
      runs: {} as PluginContext['runs'],
      subscriptions: [],
      registerRoute: (r: PluginRouteDefinition) => { routes.set(`${r.method} ${r.path}`, r); return { dispose: () => {} }; },
      registerInterval: () => ({ dispose: () => {} }),
      registerDiagnostic: () => ({ dispose: () => {} }),
    } as unknown as PluginContext;

    await pluginDefault.activate(ctx);
    expect(getHealth).not.toBeNull();

    const makeReq = (params: Record<string, string>, body: unknown = {}) => ({
      method: 'GET', path: '', query: {}, params, body, headers: {}, signal: new AbortController().signal,
    });
    const h1 = await routes.get('GET /:name/health')!.handler(makeReq({ name: 'demo_ds' }));
    const h2 = await routes.get('GET /:name/health')!.handler(makeReq({ name: 'demo_ds' }));
    expect(h1.headers?.['X-Stelaxis-Cache']).toBe('MISS');
    expect(h2.headers?.['X-Stelaxis-Cache']).toBe('HIT');

    const healthFromProvider = await getHealth!('demo_ds');
    expect(healthFromProvider?.readyForTraining).toBe(true);

    const dryRes = await routes.get('POST /:name/captions/batch')!.handler(makeReq({ name: 'demo_ds' }, { action: 'prepend_trigger', triggerWord: 'stelaxis', dryRun: true }));
    expect(dryRes.body).toMatchObject({ ok: true, dryRun: true, affectedCount: 1 });
    const applyRes = await routes.get('POST /:name/captions/batch')!.handler(makeReq({ name: 'demo_ds' }, { action: 'prepend_trigger', triggerWord: 'stelaxis', dryRun: false }));
    expect(applyRes.body).toMatchObject({ ok: true, dryRun: false, affectedCount: 1, undoAvailable: true });
    expect(fs.readFileSync(path.join(dsDir, 'a.txt'), 'utf8')).toBe('stelaxis, portrait');
    const undoRes = await routes.get('POST /:name/captions/undo')!.handler(makeReq({ name: 'demo_ds' }, {}));
    expect(undoRes.body).toMatchObject({ ok: true, restoredCount: 1, undoAvailable: false });
    expect(fs.readFileSync(path.join(dsDir, 'a.txt'), 'utf8')).toBe('portrait');
    const h3 = await routes.get('GET /:name/health')!.handler(makeReq({ name: 'demo_ds' }));
    expect(h3.headers?.['X-Stelaxis-Cache']).toBe('MISS');

    const readyRes = await routes.get('POST /:name/ready-for-train')!.handler(makeReq({ name: 'demo_ds' }));
    expect(readyRes.body).toMatchObject({ ok: true, datasetId: 'demo_ds', targetPath: '/p/stelaxis.trainer-studio?dataset=demo_ds' });
    expect(emitted).toContainEqual({ type: 'dataset.ready_for_train', datasetId: 'demo_ds', datasetName: 'demo_ds' });

    const dedupeRes = await routes.get('POST /:name/dedupe')!.handler(makeReq({ name: 'demo_ds' }, {}));
    expect(dedupeRes.body).toMatchObject({ ok: true, totalImages: 1, duplicateGroups: [] });
  });
});

function createRouteTestCtx(appData: string, getDatasetRoot?: () => string) {
  const routes = new Map<string, PluginRouteDefinition>();
  const emitted: StelaxisEvent[] = [];
  const ctx = {
    pluginId: 'stelaxis.dataset-studio',
    manifest: {} as PluginContext['manifest'],
    rootDir: appData,
    dataDir: path.join(appData, 'data'),
    appDataRoot: appData,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    events: { emit: (ev: StelaxisEvent) => { emitted.push(ev); }, on: () => ({ dispose: () => {} }) },
    settings: {
      getAll: () => ({}), get: <T,>(key: string, fb?: T) => (key === 'datasetsDir' ? getDatasetRoot?.() ?? fb : fb) as T,
      set: () => {}, getCore: <T,>(_k: string, fb?: T) => fb as T,
    },
    registry: { listResourceRefs: async () => [], registerDatasetProvider: () => ({ dispose: () => {} }) } as unknown as PluginContext['registry'],
    runs: {} as PluginContext['runs'],
    subscriptions: [],
    registerRoute: (r: PluginRouteDefinition) => { routes.set(`${r.method} ${r.path}`, r); return { dispose: () => {} }; },
    registerInterval: () => ({ dispose: () => {} }),
    registerDiagnostic: () => ({ dispose: () => {} }),
  } as unknown as PluginContext;
  const call = async (key: string, params: Record<string, string>, body: unknown = {}, headers: Record<string, string> = {}) =>
    routes.get(key)!.handler({
      method: key.split(' ')[0] ?? 'GET',
      path: key.split(' ')[1] ?? '',
      query: {},
      params,
      body,
      headers,
      signal: new AbortController().signal,
    });
  return { ctx, emitted, call };
}

describe('P18 dataset deletion identity', () => {
  async function getDeleteTag(call: ReturnType<typeof createRouteTestCtx>['call'], mode: 'junction' | 'folder') {
    const res = await call('GET /list', {});
    const { datasets } = res.body as { datasets: Array<{ name: string; importMode: string; deleteTag: string }> };
    const record = datasets.find((row) => row.name === 'same');
    expect(record?.importMode).toBe(mode);
    expect(record?.deleteTag).toMatch(/^[a-f0-9]{64}$/);
    return record!.deleteTag;
  }

  const browserHeaders = (tag?: string) => ({ 'x-stelaxis-plugin-activation': '1', ...(tag && { 'if-match': `"${tag}"` }) });

  it('preserves a same-name real directory after the approved junction was replaced and unlinks a verified junction', async () => {
    const appData = makeTmp();
    const original = makeTmp();
    const { ctx, call, emitted } = createRouteTestCtx(appData);
    await pluginDefault.activate(ctx);
    const sourceFile = path.join(original, 'source.txt');
    fs.writeFileSync(sourceFile, 'source');
    const attach = () => call('POST /import-folder', {}, { sourcePath: original, datasetName: 'same', mode: 'link' });
    expect((await attach()).body).toMatchObject({ ok: true });
    const staleTag = await getDeleteTag(call, 'junction');
    const dst = path.join(appData, 'datasets', 'same');
    fs.unlinkSync(dst);
    fs.mkdirSync(dst);
    const replacementFile = path.join(dst, 'replacement.txt');
    fs.writeFileSync(replacementFile, 'replacement');
    const events = emitted.length;
    const stale = await call('DELETE /:name', { name: 'same' }, {}, browserHeaders(staleTag));
    expect(stale).toMatchObject({ status: 412, body: { ok: false, code: 'DATASET_DELETE_STALE' } });
    expect((await call('DELETE /:name', { name: 'same' }, {}, browserHeaders())).status).toBe(428);
    expect(fs.readFileSync(replacementFile, 'utf8')).toBe('replacement');
    expect(fs.readFileSync(sourceFile, 'utf8')).toBe('source');
    expect(emitted).toHaveLength(events);

    fs.renameSync(dst, path.join(appData, 'kept-replacement'));
    expect((await attach()).body).toMatchObject({ ok: true });
    const current = await getDeleteTag(call, 'junction');
    expect((await call('DELETE /:name', { name: 'same' }, {}, browserHeaders(current))).body).toMatchObject({ ok: true, action: 'unlinked' });
    expect(fs.existsSync(dst)).toBe(false);
    expect(fs.readFileSync(sourceFile, 'utf8')).toBe('source');
    expect(fs.readFileSync(path.join(appData, 'kept-replacement', 'replacement.txt'), 'utf8')).toBe('replacement');
  });

  it('rejects a previous root and a same-type replacement object, then removes only the newly confirmed folder', async () => {
    const appData = makeTmp();
    const rootA = makeTmp(), rootB = makeTmp();
    let root = rootA;
    const { ctx, call } = createRouteTestCtx(appData, () => root);
    await pluginDefault.activate(ctx);
    const a = path.join(rootA, 'same'), b = path.join(rootB, 'same');
    for (const [dir, marker] of [[a, 'A'], [b, 'B']] as const) {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'marker.txt'), marker);
    }
    const confirmedA = await getDeleteTag(call, 'folder');
    root = rootB;
    const removeWith = (tag: string) => call('DELETE /:name', { name: 'same' }, {}, browserHeaders(tag));
    expect((await removeWith(confirmedA)).status).toBe(412);
    const confirmedB = await getDeleteTag(call, 'folder');
    const parkedB = path.join(rootB, 'parked');
    fs.renameSync(b, parkedB);
    fs.mkdirSync(b);
    fs.writeFileSync(path.join(b, 'marker.txt'), 'B2');
    expect((await removeWith(confirmedB)).status).toBe(412);
    expect(fs.readFileSync(path.join(b, 'marker.txt'), 'utf8')).toBe('B2');
    expect((await removeWith(await getDeleteTag(call, 'folder'))).body).toMatchObject({ ok: true, action: 'deleted' });
    expect(fs.existsSync(b)).toBe(false);
    expect(fs.readFileSync(path.join(parkedB, 'marker.txt'), 'utf8')).toBe('B');
    expect(fs.readFileSync(path.join(a, 'marker.txt'), 'utf8')).toBe('A');
  });
});

async function withSimulatedReadError<T>(targetPath: string, code: string, times: number, fn: () => Promise<T> | T): Promise<{ value?: T; error?: unknown; hits: number }> {
  const origSync = fs.openSync;
  const origAsync = fs.promises.open;
  const resolved = (() => {
    try { return fs.realpathSync(targetPath); } catch { return path.resolve(targetPath); }
  })();
  let hits = 0;
  const shouldInject = (filePath: fs.PathLike): boolean => {
    if (typeof filePath !== 'string' || path.basename(filePath) !== path.basename(resolved) || hits >= times) return false;
    let cand = path.resolve(filePath);
    try { cand = fs.realpathSync(filePath); } catch { cand = path.resolve(filePath); }
    if (cand !== resolved) return false;
    hits++;
    return true;
  };
  const wrappedSync = function (this: typeof fs, filePath: fs.PathLike, flags?: unknown, mode?: unknown) {
    if (shouldInject(filePath)) throw Object.assign(new Error(`simulated ${code}`), { code });
    return Reflect.apply(origSync, this, [filePath, flags, mode]);
  };
  const wrappedAsync = async function (this: typeof fs.promises, filePath: fs.PathLike, flags?: unknown, mode?: unknown) {
    if (shouldInject(filePath)) throw Object.assign(new Error(`simulated ${code}`), { code });
    return Reflect.apply(origAsync, this, [filePath, flags, mode]);
  };
  fs.openSync = wrappedSync as unknown as typeof fs.openSync;
  fs.promises.open = wrappedAsync as unknown as typeof fs.promises.open;
  try {
    return { value: await fn(), hits };
  } catch (error) {
    return { error, hits };
  } finally {
    fs.openSync = origSync;
    fs.promises.open = origAsync;
  }
}

describe('captionBatch & undo integrity (0022 regressions)', () => {
  it('treats only ENOENT as missing and aborts batch before any write on EIO/EACCES without deleting originals on undo', async () => {
    for (const errCode of ['EIO', 'EACCES'] as const) {
      const dir = makeTmp();
      const aTxt = path.join(dir, 'a.txt');
      const bTxt = path.join(dir, 'b.txt');
      const cTxt = path.join(dir, 'c.txt');
      fs.writeFileSync(path.join(dir, 'a.png'), makePng(64, 64));
      fs.writeFileSync(path.join(dir, 'b.png'), makePng(64, 64));
      fs.writeFileSync(path.join(dir, 'c.png'), makePng(64, 64));
      fs.writeFileSync(aTxt, 'valid_a', 'utf8');
      fs.writeFileSync(bTxt, 'valid_b', 'utf8');
      // c.txt intentionally missing (ENOENT)

      const undo = createCaptionUndoStore();
      const res = await withSimulatedReadError(aTxt, errCode, 1, () =>
        runCaptionBatch(dir, { action: 'prepend_trigger', triggerWord: 'stelaxis', dryRun: false }, undo),
      );
      expect(res.hits, errCode).toBe(1);
      expect(res.error, errCode).toBeDefined();
      expect(fs.readFileSync(aTxt, 'utf8'), errCode).toBe('valid_a');
      expect(fs.readFileSync(bTxt, 'utf8'), errCode).toBe('valid_b');
      expect(fs.existsSync(cTxt), errCode).toBe(false);
      expect(undo.hasUndo(dir), errCode).toBe(false);
      expect(undoLastCaptionBatch(dir, undo), errCode).toBeNull();
      expect(fs.readFileSync(aTxt, 'utf8'), errCode).toBe('valid_a');

      // Once read error clears, genuine ENOENT (c.txt) is still treated as missing and normal undo works
      const applied = runCaptionBatch(dir, { action: 'prepend_trigger', triggerWord: 'stelaxis', dryRun: false }, undo);
      expect(applied.affectedCount, errCode).toBe(3);
      expect(fs.readFileSync(aTxt, 'utf8'), errCode).toBe('stelaxis, valid_a');
      expect(fs.readFileSync(bTxt, 'utf8'), errCode).toBe('stelaxis, valid_b');
      expect(fs.readFileSync(cTxt, 'utf8'), errCode).toBe('stelaxis');
      const undone = undoLastCaptionBatch(dir, undo);
      expect(undone?.restoredCount, errCode).toBe(3);
      expect(fs.readFileSync(aTxt, 'utf8'), errCode).toBe('valid_a');
      expect(fs.readFileSync(bTxt, 'utf8'), errCode).toBe('valid_b');
      expect(fs.existsSync(cTxt), errCode).toBe(false);
    }
  });

  it('rejects batch route with non-2xx and leaves files untouched on read error, and preserves linked source images on delete', async () => {
    const appData = makeTmp();
    const source = makeTmp();
    const imgBytes = makePng(64, 64);
    fs.writeFileSync(path.join(source, 'a.png'), imgBytes);
    fs.writeFileSync(path.join(source, 'b.png'), imgBytes);
    fs.writeFileSync(path.join(source, 'a.txt'), 'old', 'utf8');

    const { ctx, call } = createRouteTestCtx(appData);
    await pluginDefault.activate(ctx);
    expect((await call('POST /import-folder', {}, { sourcePath: source, datasetName: 'demo', mode: 'link' })).body).toMatchObject({ ok: true });

    const aTxt = path.join(source, 'a.txt');
    const bTxt = path.join(source, 'b.txt');
    const batchRes = await withSimulatedReadError(aTxt, 'EIO', 1, () =>
      call('POST /:name/captions/batch', { name: 'demo' }, { action: 'prepend_trigger', triggerWord: 'test', dryRun: false }),
    );
    expect(batchRes.hits).toBe(1);
    expect(batchRes.value?.status).toBeGreaterThanOrEqual(400);
    expect(batchRes.value?.body).toMatchObject({ ok: false });
    expect(fs.readFileSync(aTxt, 'utf8')).toBe('old');
    expect(fs.existsSync(bTxt)).toBe(false);

    // Normal batch + manual edit conflict via routes must not overwrite or delete manual captions
    expect((await call('POST /:name/captions/batch', { name: 'demo' }, { action: 'prepend_trigger', triggerWord: 'test', dryRun: false })).body).toMatchObject({ ok: true, affectedCount: 2 });
    expect((await call('PUT /:name/caption', { name: 'demo' }, { filename: 'a.png', caption: 'human a' })).body).toMatchObject({ ok: true });
    expect((await call('PUT /:name/caption', { name: 'demo' }, { filename: 'b.png', caption: 'human b' })).body).toMatchObject({ ok: true });
    const undoRes = await call('POST /:name/captions/undo', { name: 'demo' });
    expect(undoRes.status).toBeGreaterThanOrEqual(400);
    expect(undoRes.body).toMatchObject({ ok: false });
    expect(fs.readFileSync(aTxt, 'utf8')).toBe('human a');
    expect(fs.readFileSync(bTxt, 'utf8')).toBe('human b');

    // Deleting link removes junction while keeping original source image & manual captions intact
    expect((await call('DELETE /:name', { name: 'demo' })).body).toMatchObject({ ok: true, action: 'unlinked' });
    expect(fs.readFileSync(path.join(source, 'a.png')).equals(imgBytes)).toBe(true);
    expect(fs.readFileSync(aTxt, 'utf8')).toBe('human a');
    expect(fs.readFileSync(bTxt, 'utf8')).toBe('human b');
  });

  it('aborts entire undo without popping snapshot on manual edit, newly-created caption edit, deletion, or read error', async () => {
    const scenarios: { name: string; mutate: (aTxt: string, bTxt: string) => void; expectA: string; expectB: string | null }[] = [
      {
        name: 'existing caption manually modified',
        mutate: (aTxt) => fs.writeFileSync(aTxt, 'human_edit_a', 'utf8'),
        expectA: 'human_edit_a',
        expectB: 'stelaxis',
      },
      {
        name: 'batch-created caption manually modified',
        mutate: (_aTxt, bTxt) => fs.writeFileSync(bTxt, 'human_edit_b', 'utf8'),
        expectA: 'stelaxis, old_a',
        expectB: 'human_edit_b',
      },
      {
        name: 'batch-created caption deleted after batch',
        mutate: (_aTxt, bTxt) => fs.unlinkSync(bTxt),
        expectA: 'stelaxis, old_a',
        expectB: null,
      },
    ];

    for (const sc of scenarios) {
      const dir = makeTmp();
      const aTxt = path.join(dir, 'a.txt');
      const bTxt = path.join(dir, 'b.txt');
      fs.writeFileSync(path.join(dir, 'a.png'), makePng(64, 64));
      fs.writeFileSync(path.join(dir, 'b.png'), makePng(64, 64));
      fs.writeFileSync(aTxt, 'old_a', 'utf8');
      const undo = createCaptionUndoStore();
      runCaptionBatch(dir, { action: 'prepend_trigger', triggerWord: 'stelaxis', dryRun: false }, undo);
      const beforeSnap = undo.peek(dir);
      sc.mutate(aTxt, bTxt);

      expect(() => undoLastCaptionBatch(dir, undo), sc.name).toThrow();
      expect(fs.readFileSync(aTxt, 'utf8'), sc.name).toBe(sc.expectA);
      expect(fs.existsSync(bTxt) ? fs.readFileSync(bTxt, 'utf8') : null, sc.name).toBe(sc.expectB);
      expect(undo.hasUndo(dir), sc.name).toBe(true);
      expect(undo.peek(dir)?.snapshotId, sc.name).toBe(beforeSnap?.snapshotId);
    }

    // Read error during undo conflict check must not write anything and must preserve snapshot for retry
    const dir = makeTmp();
    const aTxt = path.join(dir, 'a.txt');
    const bTxt = path.join(dir, 'b.txt');
    fs.writeFileSync(path.join(dir, 'a.png'), makePng(64, 64));
    fs.writeFileSync(path.join(dir, 'b.png'), makePng(64, 64));
    fs.writeFileSync(aTxt, 'old_a', 'utf8');
    fs.writeFileSync(bTxt, 'old_b', 'utf8');
    const undo = createCaptionUndoStore();
    runCaptionBatch(dir, { action: 'prepend_trigger', triggerWord: 'stelaxis', dryRun: false }, undo);

    const readErr = await withSimulatedReadError(aTxt, 'EACCES', 1, () => undoLastCaptionBatch(dir, undo));
    expect(readErr.hits).toBe(1);
    expect(readErr.error).toBeDefined();
    expect(fs.readFileSync(aTxt, 'utf8')).toBe('stelaxis, old_a');
    expect(fs.readFileSync(bTxt, 'utf8')).toBe('stelaxis, old_b');
    expect(undo.hasUndo(dir)).toBe(true);

    const retried = undoLastCaptionBatch(dir, undo);
    expect(retried?.restoredCount).toBe(2);
    expect(fs.readFileSync(aTxt, 'utf8')).toBe('old_a');
    expect(fs.readFileSync(bTxt, 'utf8')).toBe('old_b');
    expect(undo.hasUndo(dir)).toBe(false);
  });

  it('retains undo recoverability when undo write or unlink fails mid-way and succeeds on retry', () => {
    // 1. Write (renameSync) failure on a.txt after b.txt is restored in reverse order
    const dir = makeTmp();
    const aTxt = path.join(dir, 'a.txt');
    const bTxt = path.join(dir, 'b.txt');
    fs.writeFileSync(path.join(dir, 'a.png'), makePng(64, 64));
    fs.writeFileSync(path.join(dir, 'b.png'), makePng(64, 64));
    fs.writeFileSync(aTxt, 'old_a', 'utf8');
    fs.writeFileSync(bTxt, 'old_b', 'utf8');
    const undo = createCaptionUndoStore();
    runCaptionBatch(dir, { action: 'prepend_trigger', triggerWord: 'stelaxis', dryRun: false }, undo);

    const origRename = fs.renameSync;
    let renameHits = 0;
    fs.renameSync = (oldPath, newPath) => {
      if (path.resolve(String(newPath)) === path.resolve(aTxt) && renameHits++ === 0) {
        throw Object.assign(new Error('simulated rename EIO'), { code: 'EIO' });
      }
      return origRename.call(fs, oldPath, newPath);
    };
    try {
      expect(() => undoLastCaptionBatch(dir, undo)).toThrow();
    } finally {
      fs.renameSync = origRename;
    }
    expect(renameHits).toBe(1);
    expect(undo.hasUndo(dir)).toBe(true);

    undoLastCaptionBatch(dir, undo);
    expect(fs.readFileSync(aTxt, 'utf8')).toBe('old_a');
    expect(fs.readFileSync(bTxt, 'utf8')).toBe('old_b');
    expect(undo.hasUndo(dir)).toBe(false);

    // 2. Unlink failure when removing a batch-created caption file
    const dir2 = makeTmp();
    const cTxt = path.join(dir2, 'c.txt');
    fs.writeFileSync(path.join(dir2, 'c.png'), makePng(64, 64));
    const undo2 = createCaptionUndoStore();
    runCaptionBatch(dir2, { action: 'prepend_trigger', triggerWord: 'stelaxis', dryRun: false }, undo2);
    expect(fs.existsSync(cTxt)).toBe(true);

    const origUnlink = fs.unlinkSync;
    let unlinkHits = 0;
    fs.unlinkSync = (target) => {
      if (path.resolve(String(target)) === path.resolve(cTxt) && unlinkHits++ === 0) {
        throw Object.assign(new Error('simulated unlink EIO'), { code: 'EIO' });
      }
      return origUnlink.call(fs, target);
    };
    try {
      expect(() => undoLastCaptionBatch(dir2, undo2)).toThrow();
    } finally {
      fs.unlinkSync = origUnlink;
    }
    expect(unlinkHits).toBe(1);
    expect(fs.existsSync(cTxt)).toBe(true);
    expect(undo2.hasUndo(dir2)).toBe(true);

    const retryUnlink = undoLastCaptionBatch(dir2, undo2);
    expect(retryUnlink?.restoredCount).toBe(1);
    expect(fs.existsSync(cTxt)).toBe(false);
    expect(undo2.hasUndo(dir2)).toBe(false);
  });
});

describe('captionBatch & undo byte-integrity (0023 regressions)', () => {
  it('rejects linked GBK (d6d0cec4) caption in a mixed batch before any write without touching originals or UTF-8 peers', async () => {
    const appData = makeTmp();
    const source = makeTmp();
    const gbkBytes = Buffer.from('d6d0cec4', 'hex');
    const peerUtf8 = Buffer.from('青花瓷, 室内', 'utf8');
    fs.writeFileSync(path.join(source, 'a.png'), makePng(64, 64));
    fs.writeFileSync(path.join(source, 'b.png'), makePng(64, 64));
    fs.writeFileSync(path.join(source, 'c.png'), makePng(64, 64));
    const aTxt = path.join(source, 'a.txt');
    const bTxt = path.join(source, 'b.txt');
    const cTxt = path.join(source, 'c.txt');
    fs.writeFileSync(aTxt, gbkBytes);
    fs.writeFileSync(bTxt, peerUtf8);

    const { ctx, call } = createRouteTestCtx(appData);
    await pluginDefault.activate(ctx);
    expect((await call('POST /import-folder', {}, { sourcePath: source, datasetName: 'gbk_demo', mode: 'link' })).body)
      .toMatchObject({ ok: true });

    const dryRes = await call('POST /:name/captions/batch', { name: 'gbk_demo' }, {
      action: 'prepend_trigger', triggerWord: '测试词', dryRun: true,
    });
    expect(dryRes.body).toMatchObject({ ok: false });
    expect(dryRes.status ?? 200).toBeGreaterThanOrEqual(400);

    const applyRes = await call('POST /:name/captions/batch', { name: 'gbk_demo' }, {
      action: 'prepend_trigger', triggerWord: '测试词', dryRun: false,
    });
    expect(applyRes.body).toMatchObject({ ok: false });
    expect(applyRes.status ?? 200).toBeGreaterThanOrEqual(400);
    expect(String((applyRes.body as { error?: unknown }).error ?? '').length).toBeGreaterThan(0);

    // Zero writes to linked GBK original, peer valid UTF-8 caption, or missing caption
    expect(fs.readFileSync(aTxt).toString('hex')).toBe('d6d0cec4');
    expect(fs.readFileSync(bTxt).equals(peerUtf8)).toBe(true);
    expect(fs.existsSync(cTxt)).toBe(false);

    // Rejected batch must not push any undo snapshot
    const undoRes = await call('POST /:name/captions/undo', { name: 'gbk_demo' });
    expect(undoRes.status).toBe(404);
    expect(undoRes.body).toMatchObject({ ok: false });
    expect(fs.readFileSync(aTxt).toString('hex')).toBe('d6d0cec4');

    // Direct engine API also rejects before writing and leaves undo store empty
    const undo = createCaptionUndoStore();
    expect(() => runCaptionBatch(source, { action: 'prepend_trigger', triggerWord: 'test', dryRun: false }, undo)).toThrow();
    expect(undo.hasUndo(source)).toBe(false);
    expect(fs.readFileSync(aTxt).toString('hex')).toBe('d6d0cec4');
    expect(fs.readFileSync(bTxt).equals(peerUtf8)).toBe(true);
    expect(fs.existsSync(cTxt)).toBe(false);
  });

  it('applies and undoes valid UTF-8 Chinese captions normally and restores UTF-8 BOM (efbbbf) files byte-for-byte', () => {
    const dir = makeTmp();
    const zhOrig = Buffer.from('古风少女, 水墨画', 'utf8');
    const bomOrig = Buffer.concat([Buffer.from('efbbbf', 'hex'), Buffer.from('人像, 暖光\r\n', 'utf8')]);
    fs.writeFileSync(path.join(dir, 'a_zh.png'), makePng(64, 64));
    fs.writeFileSync(path.join(dir, 'b_bom.png'), makePng(64, 64));
    fs.writeFileSync(path.join(dir, 'c_new.png'), makePng(64, 64));
    const zhTxt = path.join(dir, 'a_zh.txt');
    const bomTxt = path.join(dir, 'b_bom.txt');
    const newTxt = path.join(dir, 'c_new.txt');
    fs.writeFileSync(zhTxt, zhOrig);
    fs.writeFileSync(bomTxt, bomOrig);

    const undo = createCaptionUndoStore();
    const dry = runCaptionBatch(dir, { action: 'prepend_trigger', triggerWord: '国风测试', dryRun: true }, undo);
    expect(dry.affectedCount).toBe(3);
    expect(fs.readFileSync(bomTxt).equals(bomOrig)).toBe(true);

    const applied = runCaptionBatch(dir, { action: 'prepend_trigger', triggerWord: '国风测试', dryRun: false }, undo);
    expect(applied.affectedCount).toBe(3);
    expect(applied.undoAvailable).toBe(true);
    expect(fs.readFileSync(zhTxt, 'utf8')).toBe('国风测试, 古风少女, 水墨画');
    expect(fs.readFileSync(bomTxt, 'utf8')).toBe('国风测试, 人像, 暖光');
    expect(fs.readFileSync(newTxt, 'utf8')).toBe('国风测试');

    const idempotent = runCaptionBatch(dir, { action: 'prepend_trigger', triggerWord: '国风测试', dryRun: false }, undo);
    expect(idempotent.affectedCount).toBe(0);

    const undone = undoLastCaptionBatch(dir, undo);
    expect(undone?.restoredCount).toBe(3);
    expect(undone?.undoAvailable).toBe(false);
    expect(fs.readFileSync(zhTxt).equals(zhOrig)).toBe(true);
    expect(fs.readFileSync(bomTxt).equals(bomOrig)).toBe(true);
    expect(fs.readFileSync(bomTxt).subarray(0, 3).toString('hex')).toBe('efbbbf');
    expect(fs.existsSync(newTxt)).toBe(false);
  });

  it('retries partial linked-dataset undo after mid-way renameSync EIO while restoring original BOM bytes and enforcing manual-edit conflict protection', async () => {
    const appData = makeTmp();
    const source = makeTmp();
    const aOrig = Buffer.concat([Buffer.from('efbbbf', 'hex'), Buffer.from('old, 中文原件', 'utf8')]);
    fs.writeFileSync(path.join(source, 'a.png'), makePng(64, 64));
    fs.writeFileSync(path.join(source, 'b.png'), makePng(64, 64));
    const aTxt = path.join(source, 'a.txt');
    const bTxt = path.join(source, 'b.txt');
    fs.writeFileSync(aTxt, aOrig);

    const { ctx, call } = createRouteTestCtx(appData);
    await pluginDefault.activate(ctx);
    expect((await call('POST /import-folder', {}, { sourcePath: source, datasetName: 'retry_demo', mode: 'link' })).body)
      .toMatchObject({ ok: true });

    expect((await call('POST /:name/captions/batch', { name: 'retry_demo' }, {
      action: 'prepend_trigger', triggerWord: 'test', dryRun: false,
    })).body).toMatchObject({ ok: true, affectedCount: 2, undoAvailable: true });
    expect(fs.readFileSync(aTxt, 'utf8')).toBe('test, old, 中文原件');
    expect(fs.readFileSync(bTxt, 'utf8')).toBe('test');

    // Inject transient EIO on a.txt rename during undo after b.txt is unlinked
    const origRename = fs.renameSync;
    let hit = false;
    fs.renameSync = (from, to) => {
      if (String(to).endsWith('a.txt') && !hit) {
        hit = true;
        throw Object.assign(new Error('failed'), { code: 'EIO' });
      }
      return origRename.call(fs, from, to);
    };
    let partialRes;
    try {
      partialRes = await call('POST /:name/captions/undo', { name: 'retry_demo' });
    } finally {
      fs.renameSync = origRename;
    }
    expect(hit).toBe(true);
    expect(partialRes.status).toBe(500);
    expect(partialRes.body).toMatchObject({ ok: false, undoAvailable: true });
    expect(fs.existsSync(bTxt)).toBe(false);
    expect(fs.readFileSync(aTxt, 'utf8')).toBe('test, old, 中文原件');

    // Retry undo completes remaining a.txt and restores original efbbbf BOM byte-for-byte
    const retryRes = await call('POST /:name/captions/undo', { name: 'retry_demo' });
    expect(retryRes.body).toMatchObject({ ok: true, restoredCount: 1, undoAvailable: false });
    expect(fs.readFileSync(aTxt).equals(aOrig)).toBe(true);
    expect(fs.readFileSync(aTxt).subarray(0, 3).toString('hex')).toBe('efbbbf');
    expect(fs.existsSync(bTxt)).toBe(false);

    // Byte-level manual edit (including BOM-only mutation and normal route edit) must block undo with 409
    expect((await call('POST /:name/captions/batch', { name: 'retry_demo' }, {
      action: 'prepend_trigger', triggerWord: 'test', dryRun: false,
    })).body).toMatchObject({ ok: true, affectedCount: 2, undoAvailable: true });

    const bomOnlyEdit = Buffer.concat([Buffer.from('efbbbf', 'hex'), Buffer.from('test, old, 中文原件', 'utf8')]);
    fs.writeFileSync(aTxt, bomOnlyEdit);
    const bomConflictRes = await call('POST /:name/captions/undo', { name: 'retry_demo' });
    expect(bomConflictRes.status).toBe(409);
    expect(bomConflictRes.body).toMatchObject({ ok: false, code: 'UNDO_CONFLICT', undoAvailable: true });
    expect(fs.readFileSync(aTxt).equals(bomOnlyEdit)).toBe(true);
    expect(fs.readFileSync(bTxt, 'utf8')).toBe('test');

    expect((await call('PUT /:name/caption', { name: 'retry_demo' }, { filename: 'a.png', caption: '手工改写, 中文' })).body)
      .toMatchObject({ ok: true });
    const manualConflictRes = await call('POST /:name/captions/undo', { name: 'retry_demo' });
    expect(manualConflictRes.status).toBe(409);
    expect(manualConflictRes.body).toMatchObject({ ok: false, code: 'UNDO_CONFLICT', undoAvailable: true });
    expect(fs.readFileSync(aTxt, 'utf8')).toBe('手工改写, 中文');
    expect(fs.readFileSync(bTxt, 'utf8')).toBe('test');
  });
});

interface GalleryItem0024 {
  filename: string;
  caption: string;
  hasCaptionFile?: boolean;
  hasCaption?: boolean;
  captionStatus?: string;
  captionEditable?: boolean;
  captionError?: string;
  captionErrorCode?: string;
}

interface HealthBody0024 {
  totalImages: number;
  captionedCount: number;
  missingCaptionFiles: string[];
  emptyCaptionFiles?: string[];
  captionReadErrorFiles?: string[];
  readyForTraining: boolean;
}

describe('single-caption protection & gallery tri-state (0024 regressions)', () => {
  it('distinguishes GBK read_error, EIO read_error, missing, valid empty, and valid UTF-8 Chinese in GET /:name/items and health', async () => {
    const appData = makeTmp();
    const source = makeTmp();
    const gbkBytes = Buffer.from('d6d0cec4', 'hex');
    const truncUtf8 = Buffer.from('e4b8', 'hex');
    const img = makePng(512, 512);
    for (const name of ['a_gbk', 'b_trunc', 'c_eio', 'd_missing', 'e_empty', 'f_ws', 'g_ok']) {
      fs.writeFileSync(path.join(source, `${name}.png`), img);
    }
    const gbkTxt = path.join(source, 'a_gbk.txt');
    const truncTxt = path.join(source, 'b_trunc.txt');
    const eioTxt = path.join(source, 'c_eio.txt');
    const emptyTxt = path.join(source, 'e_empty.txt');
    const wsTxt = path.join(source, 'f_ws.txt');
    const okTxt = path.join(source, 'g_ok.txt');
    fs.writeFileSync(gbkTxt, gbkBytes);
    fs.writeFileSync(truncTxt, truncUtf8);
    fs.writeFileSync(eioTxt, '中文标注, 正常', 'utf8');
    // d_missing.txt intentionally omitted (ENOENT)
    fs.writeFileSync(emptyTxt, '', 'utf8');
    fs.writeFileSync(wsTxt, '   \r\n\t  ', 'utf8');
    fs.writeFileSync(okTxt, '青花瓷, 室内光', 'utf8');

    const { ctx, call } = createRouteTestCtx(appData);
    await pluginDefault.activate(ctx);
    expect((await call('POST /import-folder', {}, { sourcePath: source, datasetName: 'tri_state', mode: 'link' })).body)
      .toMatchObject({ ok: true });

    const itemsWithEio = await withSimulatedReadError(eioTxt, 'EIO', 2, () =>
      call('GET /:name/items', { name: 'tri_state' }),
    );
    expect(itemsWithEio.hits).toBeGreaterThanOrEqual(1);
    const items = (itemsWithEio.value?.body as { items: GalleryItem0024[] }).items;
    const byName = new Map(items.map((it) => [it.filename, it]));

    const gbkItem = byName.get('a_gbk.png');
    expect(gbkItem).toMatchObject({
      filename: 'a_gbk.png',
      caption: '',
      hasCaption: false,
      hasCaptionFile: true,
      captionStatus: 'read_error',
      captionEditable: false,
      captionErrorCode: 'INVALID_UTF8',
    });
    expect((gbkItem?.captionError ?? '').length).toBeGreaterThan(0);

    const truncItem = byName.get('b_trunc.png');
    expect(truncItem).toMatchObject({
      filename: 'b_trunc.png',
      caption: '',
      hasCaption: false,
      hasCaptionFile: true,
      captionStatus: 'read_error',
      captionEditable: false,
      captionErrorCode: 'INVALID_UTF8',
    });

    const eioItem = byName.get('c_eio.png');
    expect(eioItem).toMatchObject({
      filename: 'c_eio.png',
      caption: '',
      hasCaption: false,
      captionStatus: 'read_error',
      captionEditable: false,
      captionErrorCode: 'EIO',
    });
    expect((eioItem?.captionError ?? '').length).toBeGreaterThan(0);

    expect(byName.get('d_missing.png')).toMatchObject({
      filename: 'd_missing.png',
      caption: '',
      hasCaptionFile: false,
      hasCaption: false,
      captionStatus: 'missing',
      captionEditable: true,
    });
    expect(byName.get('d_missing.png')?.captionError).toBeUndefined();

    expect(byName.get('e_empty.png')).toMatchObject({
      filename: 'e_empty.png',
      caption: '',
      hasCaptionFile: true,
      hasCaption: false,
      captionStatus: 'empty',
      captionEditable: true,
    });
    expect(byName.get('e_empty.png')?.captionError).toBeUndefined();

    expect(byName.get('f_ws.png')).toMatchObject({
      filename: 'f_ws.png',
      hasCaptionFile: true,
      hasCaption: false,
      captionStatus: 'empty',
      captionEditable: true,
    });

    expect(byName.get('g_ok.png')).toMatchObject({
      filename: 'g_ok.png',
      caption: '青花瓷, 室内光',
      hasCaptionFile: true,
      hasCaption: true,
      captionStatus: 'ok',
      captionEditable: true,
    });

    // Health report isolates read_error from missing/empty and blocks readyForTraining
    const healthRes = await withSimulatedReadError(eioTxt, 'EIO', 2, () =>
      call('GET /:name/health', { name: 'tri_state' }),
    );
    const health = healthRes.value?.body as HealthBody0024;
    expect(health.totalImages).toBe(7);
    expect(health.captionedCount).toBe(1);
    expect((health.captionReadErrorFiles ?? []).sort()).toEqual(['a_gbk.png', 'b_trunc.png', 'c_eio.png']);
    expect(health.missingCaptionFiles.sort()).toEqual(['d_missing.png', 'e_empty.png', 'f_ws.png']);
    expect((health.emptyCaptionFiles ?? []).sort()).toEqual(['e_empty.png', 'f_ws.png']);
    expect(health.readyForTraining).toBe(false);

    // Once transient EIO clears, next GET /:name/items recovers to ok (no stale read_error cache)
    const recoveredItems = ((await call('GET /:name/items', { name: 'tri_state' })).body as { items: GalleryItem0024[] }).items;
    expect(recoveredItems.find((it) => it.filename === 'c_eio.png')).toMatchObject({
      caption: '中文标注, 正常',
      captionStatus: 'ok',
      captionEditable: true,
    });
    // Original invalid files untouched
    expect(fs.readFileSync(gbkTxt).toString('hex')).toBe('d6d0cec4');
    expect(fs.readFileSync(truncTxt).toString('hex')).toBe('e4b8');
  });

  it('blocks direct PUT /:name/caption on GBK (422 INVALID_UTF8) and EIO/EACCES (500) without writing a single byte', async () => {
    const appData = makeTmp();
    const source = makeTmp();
    const gbkBytes = Buffer.from('d6d0cec4', 'hex');
    const validUtf8 = Buffer.from('原始中文标注, 保留', 'utf8');
    fs.writeFileSync(path.join(source, 'a.png'), makePng(64, 64));
    fs.writeFileSync(path.join(source, 'b.png'), makePng(64, 64));
    const aTxt = path.join(source, 'a.txt');
    const bTxt = path.join(source, 'b.txt');
    fs.writeFileSync(aTxt, gbkBytes);
    fs.writeFileSync(bTxt, validUtf8);

    const { ctx, call } = createRouteTestCtx(appData);
    await pluginDefault.activate(ctx);
    expect((await call('POST /import-folder', {}, { sourcePath: source, datasetName: 'direct_put', mode: 'link' })).body)
      .toMatchObject({ ok: true });

    // Roundtrip bug case: saving empty string '' onto GBK caption must return 422 INVALID_UTF8 and keep d6d0cec4
    const emptySaveRes = await call('PUT /:name/caption', { name: 'direct_put' }, { filename: 'a.png', caption: '' });
    expect(emptySaveRes.status).toBe(422);
    expect(emptySaveRes.body).toMatchObject({ ok: false, code: 'INVALID_UTF8' });
    expect(String((emptySaveRes.body as { error?: unknown }).error ?? '').length).toBeGreaterThan(0);
    expect(fs.readFileSync(aTxt).toString('hex')).toBe('d6d0cec4');

    // Direct overwrite attempt with new UTF-8 text onto GBK file must also be rejected with 422 INVALID_UTF8
    const newTextSaveRes = await call('PUT /:name/caption', { name: 'direct_put' }, { filename: 'a.png', caption: '强行覆盖' });
    expect(newTextSaveRes.status).toBe(422);
    expect(newTextSaveRes.body).toMatchObject({ ok: false, code: 'INVALID_UTF8' });
    expect(fs.readFileSync(aTxt).toString('hex')).toBe('d6d0cec4');

    // EIO and EACCES read errors on existing file must return 500 and keep original bytes untouched
    for (const errCode of ['EIO', 'EACCES'] as const) {
      const ioRes = await withSimulatedReadError(bTxt, errCode, 1, () =>
        call('PUT /:name/caption', { name: 'direct_put' }, { filename: 'b.png', caption: '不应写入' }),
      );
      expect(ioRes.hits, errCode).toBe(1);
      expect(ioRes.value?.status, errCode).toBe(500);
      expect(ioRes.value?.body, errCode).toMatchObject({ ok: false, code: errCode });
      expect(fs.readFileSync(bTxt).equals(validUtf8), errCode).toBe(true);
    }
  });

  it('rejects save and preserves bytes when caption file becomes corrupt (same-size GBK or EIO) after gallery was opened', async () => {
    const appData = makeTmp();
    const source = makeTmp();
    const initialBytes = Buffer.from('abcd', 'utf8'); // 4 bytes — same length as GBK d6d0cec4
    const gbkBytes = Buffer.from('d6d0cec4', 'hex');  // 4 bytes
    const secondInitial = Buffer.from('稳定中文标注', 'utf8');
    fs.writeFileSync(path.join(source, 'a.png'), makePng(64, 64));
    fs.writeFileSync(path.join(source, 'b.png'), makePng(64, 64));
    const aTxt = path.join(source, 'a.txt');
    const bTxt = path.join(source, 'b.txt');
    fs.writeFileSync(aTxt, initialBytes);
    fs.writeFileSync(bTxt, secondInitial);

    const { ctx, call } = createRouteTestCtx(appData);
    await pluginDefault.activate(ctx);
    expect((await call('POST /import-folder', {}, { sourcePath: source, datasetName: 'corrupt_after_open', mode: 'link' })).body)
      .toMatchObject({ ok: true });

    // User opens gallery while both files are healthy UTF-8 (primes cache)
    const initialItems = ((await call('GET /:name/items', { name: 'corrupt_after_open' })).body as { items: GalleryItem0024[] }).items;
    expect(initialItems.find((it) => it.filename === 'a.png')).toMatchObject({ caption: 'abcd', captionStatus: 'ok', captionEditable: true });
    expect(initialItems.find((it) => it.filename === 'b.png')).toMatchObject({ caption: '稳定中文标注', captionStatus: 'ok', captionEditable: true });

    // External tool corrupts a.txt to 4-byte GBK while editor is open
    fs.writeFileSync(aTxt, gbkBytes);

    // User clicks Save in editor -> backend must reject 422 INVALID_UTF8 and preserve exact d6d0cec4 bytes
    const saveGbk = await call('PUT /:name/caption', { name: 'corrupt_after_open' }, { filename: 'a.png', caption: 'abcd, edited' });
    expect(saveGbk.status).toBe(422);
    expect(saveGbk.body).toMatchObject({ ok: false, code: 'INVALID_UTF8' });
    expect(fs.readFileSync(aTxt).toString('hex')).toBe('d6d0cec4');

    // Re-fetching gallery items immediately reflects read_error (no stale ok cache even with identical byte length)
    const refreshed = ((await call('GET /:name/items', { name: 'corrupt_after_open' })).body as { items: GalleryItem0024[] }).items;
    expect(refreshed.find((it) => it.filename === 'a.png')).toMatchObject({
      caption: '',
      captionStatus: 'read_error',
      captionEditable: false,
      captionErrorCode: 'INVALID_UTF8',
    });

    // External I/O failure on b.txt while editor is open -> backend rejects 500 and preserves secondInitial
    const saveEio = await withSimulatedReadError(bTxt, 'EIO', 1, () =>
      call('PUT /:name/caption', { name: 'corrupt_after_open' }, { filename: 'b.png', caption: '改写失败' }),
    );
    expect(saveEio.hits).toBe(1);
    expect(saveEio.value?.status).toBe(500);
    expect(saveEio.value?.body).toMatchObject({ ok: false, code: 'EIO' });
    expect(fs.readFileSync(bTxt).equals(secondInitial)).toBe(true);
  });

  it('allows valid UTF-8 Chinese updates, creating missing captions, updating empty files, and preserves 0023 BOM/CRLF/Emoji/undo behavior', async () => {
    const appData = makeTmp();
    const source = makeTmp();
    const bomCrlfEmoji = Buffer.from('\ufeff中文, 🚀\r\n', 'utf8');
    fs.writeFileSync(path.join(source, 'zh.png'), makePng(512, 512));
    fs.writeFileSync(path.join(source, 'miss.png'), makePng(512, 512));
    fs.writeFileSync(path.join(source, 'zero.png'), makePng(512, 512));
    fs.writeFileSync(path.join(source, 'bom.png'), makePng(512, 512));
    const zhTxt = path.join(source, 'zh.txt');
    const missTxt = path.join(source, 'miss.txt');
    const zeroTxt = path.join(source, 'zero.txt');
    const bomTxt = path.join(source, 'bom.txt');
    fs.writeFileSync(zhTxt, '原中文', 'utf8');
    // miss.txt does not exist
    fs.writeFileSync(zeroTxt, '', 'utf8');
    fs.writeFileSync(bomTxt, bomCrlfEmoji);

    const { ctx, call } = createRouteTestCtx(appData);
    await pluginDefault.activate(ctx);
    expect((await call('POST /import-folder', {}, { sourcePath: source, datasetName: 'valid_ops', mode: 'link' })).body)
      .toMatchObject({ ok: true });

    // 1. Update valid UTF-8 Chinese caption
    const u1 = await call('PUT /:name/caption', { name: 'valid_ops' }, { filename: 'zh.png', caption: '水墨少女, 汉服, 🌸' });
    expect(u1.status ?? 200).toBe(200);
    expect(u1.body).toMatchObject({ ok: true, hasCaption: true, captionStatus: 'ok', captionEditable: true });
    expect(fs.readFileSync(zhTxt, 'utf8')).toBe('水墨少女, 汉服, 🌸');

    // 2. Create caption for genuinely missing (.txt ENOENT) image
    const u2 = await call('PUT /:name/caption', { name: 'valid_ops' }, { filename: 'miss.png', caption: '新建中文标注' });
    expect(u2.status ?? 200).toBe(200);
    expect(u2.body).toMatchObject({ ok: true, hasCaption: true, captionStatus: 'ok', captionEditable: true });
    expect(fs.readFileSync(missTxt, 'utf8')).toBe('新建中文标注');

    // 3. Update legitimate 0-byte empty file -> ok, then clear back -> empty
    const u3 = await call('PUT /:name/caption', { name: 'valid_ops' }, { filename: 'zero.png', caption: '从空文件补全' });
    expect(u3.status ?? 200).toBe(200);
    expect(u3.body).toMatchObject({ ok: true, hasCaption: true, captionStatus: 'ok', captionEditable: true });
    expect(fs.readFileSync(zeroTxt, 'utf8')).toBe('从空文件补全');

    const u4 = await call('PUT /:name/caption', { name: 'valid_ops' }, { filename: 'zero.png', caption: '' });
    expect(u4.status ?? 200).toBe(200);
    expect(u4.body).toMatchObject({ ok: true, hasCaption: false, captionStatus: 'empty', captionEditable: true });
    expect(fs.readFileSync(zeroTxt, 'utf8')).toBe('');

    // 4. 0023 batch + BOM/CRLF/Emoji + manual BOM mutation 409 conflict + retry still pass
    expect((await call('POST /:name/captions/batch', { name: 'valid_ops' }, {
      action: 'prepend_trigger', triggerWord: 'stelaxis', dryRun: false,
    })).body).toMatchObject({ ok: true, undoAvailable: true });
    const modifiedBom = fs.readFileSync(bomTxt);
    fs.writeFileSync(bomTxt, Buffer.concat([Buffer.from('efbbbf', 'hex'), modifiedBom]));
    expect((await call('POST /:name/captions/undo', { name: 'valid_ops' })).status).toBe(409);
    fs.writeFileSync(bomTxt, modifiedBom);
    expect((await call('POST /:name/captions/undo', { name: 'valid_ops' })).body).toMatchObject({ ok: true });
    expect(fs.readFileSync(bomTxt).equals(bomCrlfEmoji)).toBe(true);
  });
});
