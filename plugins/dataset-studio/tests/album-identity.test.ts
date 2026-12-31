import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { expect, it, vi } from 'vitest';
import type { PluginContext, PluginRouteDefinition } from '@stelaxis/plugin-sdk';
import plugin, { type DatasetStudioProvider } from '../src/server.js';
import { AlbumEdits, readAlbumPages } from '../src/albumPages.js';
import { itemKey, type Album, type MediaRow } from '../src/albumTypes.js';

const plain = '样例';
const padded = '\u3000' + plain;

it('never reads, checks locks or writes through a trimmed sibling album ID', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-album-id-'));
  const root = path.join(home, 'datasets');
  const routes = new Map<string, PluginRouteDefinition>();
  const refs = vi.fn(async () => []);
  const emit = vi.fn();
  let provider: DatasetStudioProvider | undefined;
  const ctx = {
    pluginId: 'stelaxis.dataset-studio', appDataRoot: home, dataDir: path.join(home, 'data'),
    subscriptions: [], settings: { get: (_key: string, fallback: unknown) => fallback },
    registry: { listResourceRefs: refs, registerDatasetProvider: (p: DatasetStudioProvider) => { provider = p; } },
    events: { emit }, registerDiagnostic: () => {},
    registerRoute: (route: PluginRouteDefinition) => routes.set(route.method + ' ' + route.path, route),
  } as unknown as PluginContext;
  const call = (key: string, id = '', body: unknown = {}) => routes.get(key)!.handler({
    method: key.split(' ')[0]!, path: '', params: { name: id, id, file: itemKey('a.png') },
    query: { limit: '100' }, headers: { 'x-stelaxis-plugin-activation': '1' }, body,
    signal: new AbortController().signal,
  });
  const read = (id: string) => fs.readFileSync(path.join(root, id, 'a.txt'), 'utf8');
  try {
    const pixels = new PNG({ width: 2, height: 2 });
    pixels.data.fill(255);
    const image = PNG.sync.write(pixels);
    for (const id of [plain, padded]) {
      const dir = path.join(root, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'a.png'), image);
      fs.writeFileSync(path.join(dir, 'a.txt'), id === plain ? 'plain' : 'padded');
    }
    const exact = '\u3000a.png';
    const pairedText = path.join(root, plain, '\u3000a.txt');
    fs.writeFileSync(path.join(root, plain, exact), image);
    fs.writeFileSync(pairedText, 'separate');
    await plugin.activate(ctx);
    const { datasets } = (await call('GET /datasets')).body as { datasets: Album[] };
    const disabled = datasets.find(d => d.id === padded);
    expect(disabled).toMatchObject({ id: padded, name: padded, unreadable: true });
    expect(disabled?.removalKey).toBeUndefined();
    expect(disabled?.cover).toBeUndefined();
    expect(datasets.find(d => d.id === plain)?.removalKey).toMatch(/^[a-f0-9]{64}$/);
    expect((await call('GET /list')).body).toMatchObject({ datasets: [{ id: plain }] });
    expect((await provider!.listDatasets()).map(row => row.id)).toEqual([plain]);
    expect(await provider!.getDataset(padded)).toBeNull();
    expect(await provider!.getDatasetHealth(padded)).toBeNull();
    await expect(provider!.listMedia!(padded)).rejects.toThrow();

    const details = await call('GET /datasets/:id', plain);
    const { page } = details.body as { page: { items: MediaRow[] } };
    const row = page.items.find(item => item.filename === 'a.png')!;
    expect(row).toMatchObject({ filename: 'a.png', caption: 'plain' });
    const write = 'PUT /datasets/:id/items/:file/caption';
    const update = { revision: row.revision, caption: 'wrong' };
    refs.mockClear();
    emit.mockClear();
    const rejected = { status: 400, body: { code: 'INVALID_ALBUM_ID', error: expect.stringContaining('重命名') } };
    for (const id of [padded, plain + '\u3000', ' ' + plain, plain + '.', plain + '\u00a0']) {
      expect(await call('GET /datasets/:id', id)).toMatchObject(rejected);
      expect(await call('GET /datasets/:id/references', id)).toMatchObject(rejected);
      expect(await call(write, id, update)).toMatchObject(rejected);
    }
    expect(await call('GET /:name/items', padded)).toMatchObject(rejected);
    expect(await call('POST /:name/ready-for-train', padded)).toMatchObject(rejected);
    expect(await call('PUT /:name/caption', padded, { filename: 'a.png', caption: 'wrong' })).toMatchObject(rejected);
    expect(await call('POST /:name/captions/batch', padded,
      { action: 'prepend_trigger', triggerWord: 'x', dryRun: true })).toMatchObject(rejected);
    expect(await call('DELETE /:name', padded)).toMatchObject(rejected);
    expect(await call('DELETE /datasets/:id', padded)).toMatchObject(rejected);
    expect(refs).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect([read(plain), read(padded)]).toEqual(['plain', 'padded']);

    expect((await call(write, plain, { ...update, caption: 'correct' })).body).toMatchObject({ ok: true });
    expect([read(plain), read(padded)]).toEqual(['correct', 'padded']);
    const batch = 'POST /datasets/:id/batch-caption';
    const fields = { files: [exact], action: 'prepend_trigger', triggerWord: 'specific' };
    const preview = (await call(batch, plain, { ...fields, dryRun: true })).body as { previewId: string };
    expect(preview.previewId).toMatch(/^[a-f0-9]{64}$/);
    expect((await call(batch, plain, { ...fields, preview: preview.previewId })).body).toMatchObject({ affectedCount: 1 });
    expect(fs.readFileSync(pairedText, 'utf8')).toContain('specific');
    expect([read(plain), read(padded)]).toEqual(['correct', 'padded']);
    expect(await call('POST /datasets', '', { title: '  内\u3000部  ' })).toMatchObject({
      status: 201, body: { id: '内\u3000部' },
    });
  } finally {
    for (const sub of ctx.subscriptions) await sub.dispose();
    if (path.dirname(fs.realpathSync.native(home)) !== fs.realpathSync.native(os.tmpdir()) ||
        !path.basename(home).startsWith('stelaxis-album-id-')) throw new Error('unexpected fixture path');
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30_000);

it('requires the exact requested ID before publishing the first page or fetching later pages', async () => {
  const first = vi.fn(), append = vi.fn();
  for (const dataset of [{ id: plain }, undefined]) {
    const fetchPage = vi.fn(() => ({
      dataset, summary: { total: 2 }, page: { total: 2, cursor: 'first', items: [{ filename: 'a.png' }] },
    }));
    const host = { async fetchJson<T>(): Promise<T> { return fetchPage() as T; } };
    await expect(readAlbumPages(host, '/album', new AbortController().signal, new AlbumEdits(),
      first, append, padded)).rejects.toThrow('相册与所选相册不一致');
    expect(fetchPage).toHaveBeenCalledTimes(1);
  }
  expect(first).not.toHaveBeenCalled();
  expect(append).not.toHaveBeenCalled();
  const host = { async fetchJson<T>(): Promise<T> {
    return { dataset: { id: plain }, summary: { total: 0 }, page: { total: 0, cursor: 'ok', items: [] } } as T;
  } };
  await readAlbumPages(host, '/album', new AbortController().signal, new AlbumEdits(), first, append, plain);
  expect(first).toHaveBeenCalledTimes(1);
});
