import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PNG } from 'pngjs';
import type { DatasetMedia, PluginContext, PluginRouteDefinition } from '@stelaxis/plugin-sdk';
import { createAlbumReader, summarize } from '../src/albumIndex.js';
import { publishNew } from '../src/albumPaths.js';
import { itemKey } from '../src/albumTypes.js';
import { analyzeDatasetDuplicates } from '../src/dedupe.js';
import { stopImageWorker } from '../src/imageWorker.js';
import { sanitizeDatasetName } from '../src/pathSafety.js';
import plugin from '../src/server.js';
import { whiten } from '../src/whiteBackground.js';

let home: string;
let root: string;

function makePng(width: number, height: number, fill: (x: number, y: number) => [number, number, number, number]): Buffer {
  const img = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const [r, g, b, a] = fill(x, y);
      img.data[idx] = r;
      img.data[idx + 1] = g;
      img.data[idx + 2] = b;
      img.data[idx + 3] = a;
    }
  }
  return PNG.sync.write(img);
}

const solid = (w: number, h: number, r = 100, g = 150, b = 200, a = 255) => makePng(w, h, () => [r, g, b, a]);
const write = (key: string, data: Buffer | string) => {
  const full = path.join(root, key);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
  return full;
};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-doc06-'));
  root = path.join(home, 'datasets', 'album');
  fs.mkdirSync(root, { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await stopImageWorker();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 });
});

describe('Doc 06 dataset-studio remediation regressions', () => {
  it('rejects leading underscore and dot in sanitizeDatasetName', () => {
    for (const bad of ['_hidden', '__internal', '.env', '.secret', 'CON', '..']) {
      expect(sanitizeDatasetName(bad), bad).toBe('');
    }
    expect(sanitizeDatasetName('valid_name.v1')).toBe('valid_name.v1');
  });

  it('enforces ENOENT-only pair fallback, flags peer lowRes, and never flags source/target pair as duplicate', async () => {
    const highRes = solid(512, 512, 40, 80, 120);
    const lowRes = solid(256, 256, 40, 80, 120);
    write('source/a.png', highRes);
    write('target/a.png', lowRes);
    write('source/a.txt', 'legacy fallback');
    write('captions/a.txt', Buffer.from('d6d0cec4', 'hex')); // GBK read error (NOT ENOENT)

    const ident = solid(512, 512, 12, 34, 56);
    write('source/b.png', ident);
    write('target/b.png', ident);
    write('captions/b.txt', 'identical sides');

    const reader = createAlbumReader();
    const items = await reader.list(root);
    const pairA = items.find(i => i.filename === 'source/a.png');
    expect(pairA).toMatchObject({
      kind: 'pair',
      peer: 'target/a.png',
      lowRes: true,
      captionStatus: 'read_error',
      captionEditable: false,
      captionErrorCode: 'INVALID_UTF8',
      caption: '',
    });

    const dedupe = await analyzeDatasetDuplicates(root, { entries: items, includeNear: true });
    expect(dedupe.duplicateGroups).toEqual([]);
  });

  it('uses perceptual bucketing instead of silent drop when a same-size bucket exceeds 400 images', async () => {
    const grad = (seed: number) => {
      const a = seed % 23;
      const b = Math.floor(seed / 23) % 23;
      const flip = (seed & 1) ? 1 : -1;
      return makePng(16, 16, (x, y) => [
        ((x * (a + 3) * flip + y * 5 + seed * 3) & 0xff),
        ((y * (b + 3) + x * 7 + a * 11) & 0xff),
        (((x ^ y) * 13 + b * 17 + a * 5) & 0xff),
        255,
      ]);
    };
    for (let i = 0; i < 404; i++) {
      write(`img_${String(i).padStart(3, '0')}.png`, grad(i + 1));
    }
    // Near duplicate of img_000 (seed = 1, 1 pixel tweaked by +1 in R channel)
    const tweaked = makePng(16, 16, (x, y) => {
      const r = ((x * 4 * 1 + y * 5 + 3) & 0xff);
      const g = ((y * 3 + x * 7 + 11) & 0xff);
      const b = (((x ^ y) * 13 + 5) & 0xff);
      return x === 3 && y === 3 ? [(r + 1) & 0xff, g, b, 255] : [r, g, b, 255];
    });
    write('near_copy.png', tweaked);

    const report = await analyzeDatasetDuplicates(root, { includeNear: true });
    expect(report.totalImages).toBe(405);
    expect(report.exactGroups).toEqual([]);
    expect(report.nearGroups).toEqual([['img_000.png', 'near_copy.png']]);
  }, 60_000);

  it('normalizes tag case in summarize and excludes natural language sentences', () => {
    const base = {
      captionFile: 'a.txt', revision: 'r', captionStatus: 'ok' as const, captionEditable: true,
      kind: 'image' as const, size: 10, width: 512, height: 512, lowRes: false, corrupted: false, transparent: false,
    };
    const rows: DatasetMedia[] = [
      { ...base, filename: '1.png', caption: '1Girl, Blue Sky, 1girl\nA girl stands in the rain.' },
      { ...base, filename: '2.png', caption: '1girl，blue sky\n少女站在雨中。' },
    ];
    expect(summarize(rows).frequencies).toEqual([['1girl', 2], ['blue sky', 2]]);
  });

  it('falls back safely when fs.promises.link fails with ENOTSUP (FAT32/exFAT)', async () => {
    const err = Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
    const linkSpy = vi.spyOn(fs.promises, 'link').mockRejectedValue(err);
    const outFile = path.join(root, 'published.txt');
    await publishNew(outFile, Buffer.from('fat32-safe'));
    expect(fs.readFileSync(outFile, 'utf8')).toBe('fat32-safe');

    const alphaPng = solid(4, 4, 200, 100, 50, 128);
    write('alpha.png', alphaPng);
    const result = await whiten(root, ['alpha.png'], async () => {});
    expect(result).toEqual({ converted: 1, skipped: 0 });
    expect(fs.readFileSync(path.join(root, '_原图', 'alpha.png'))).toEqual(alphaPng);
    expect(linkSpy).toHaveBeenCalled();
  });

  it('returns distinct 400, 404, 409, and 422 status codes on albumRoutes', async () => {
    const routes = new Map<string, PluginRouteDefinition>();
    let locked = false;
    const ctx = {
      pluginId: 'stelaxis.dataset-studio',
      appDataRoot: home,
      dataDir: path.join(home, 'data'),
      settings: { get: (_k: string, fb: unknown) => fb },
      subscriptions: [],
      events: { emit: () => {} },
      registry: {
        listResourceRefs: async () => (locked ? [{ refLabel: 'train-job' }] : []),
        registerDatasetProvider: () => {},
      },
      registerRoute: (r: PluginRouteDefinition) => routes.set(`${r.method} ${r.path}`, r),
      registerDiagnostic: () => {},
    } as unknown as PluginContext;
    await plugin.activate(ctx);
    const call = (route: string, params: Record<string, string>, body: unknown = {}) =>
      routes.get(route)!.handler({
        method: route.split(' ')[0]!, path: '', params, query: {}, body, headers: {},
        signal: new AbortController().signal,
      });
    try {
      write('ok.png', solid(512, 512));
      write('ok.txt', 'hello');
      write('bad.png', solid(512, 512));
      write('bad.txt', Buffer.from('d6d0cec4', 'hex'));

      // 400: invalid dataset name (leading underscore / reserved CON)
      expect((await call('POST /datasets', {}, { title: '_hidden' })).status).toBe(400);
      expect((await call('POST /datasets', {}, { title: 'CON' })).status).toBe(400);

      // 404: nonexistent dataset or nonexistent selected file
      expect((await call('GET /datasets/:id', { id: 'missing-album' })).status).toBe(404);
      expect((await call('POST /datasets/:id/batch-caption', { id: 'album' }, {
        action: 'prepend_trigger', triggerWord: 'x', files: ['nope.png'], dryRun: true,
      })).status).toBe(404);

      // 422: read-only / invalid UTF-8 caption
      const itemsRes = await call('GET /datasets/:id/items', { id: 'album' });
      const items = (itemsRes.body as { items: DatasetMedia[] }).items;
      const badItem = items.find(i => i.filename === 'bad.png')!;
      const okItem = items.find(i => i.filename === 'ok.png')!;
      expect((await call('PUT /datasets/:id/items/:file/caption', {
        id: 'album', file: itemKey('bad.png'),
      }, { caption: 'overwrite', revision: badItem.revision })).status).toBe(422);
      expect((await call('POST /datasets/:id/batch-caption', { id: 'album' }, {
        action: 'prepend_trigger', triggerWord: 'x', files: ['bad.png'], dryRun: true,
      })).status).toBe(422);

      // 409: stale preview conflict during batch-caption & locked write
      const dryPreview = await call('POST /datasets/:id/batch-caption', { id: 'album' }, {
        action: 'prepend_trigger', triggerWord: 'x', files: ['ok.png'], dryRun: true,
      });
      const previewId = (dryPreview.body as { previewId: string }).previewId;
      write('ok.txt', 'edited-externally');
      expect((await call('POST /datasets/:id/batch-caption', { id: 'album' }, {
        action: 'prepend_trigger', triggerWord: 'x', files: ['ok.png'], dryRun: false, preview: previewId,
      })).status).toBe(409);

      locked = true;
      expect((await call('PUT /datasets/:id/items/:file/caption', {
        id: 'album', file: itemKey('ok.png'),
      }, { caption: 'blocked', revision: okItem.revision })).status).toBe(409);
    } finally {
      for (const sub of ctx.subscriptions) await sub.dispose();
    }
  });
});
