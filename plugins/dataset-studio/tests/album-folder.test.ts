import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import type { PluginContext, PluginRouteDefinition } from '@stelaxis/plugin-sdk';
import plugin from '../src/server.js';
import type { Details, MediaRow } from '../src/albumTypes.js';
import { MAX_CAPTION_BYTES } from '../src/captionFs.js';

const id = '色块 第二套';
const routes = new Map<string, PluginRouteDefinition>();
const pixel = new PNG({ width: 2, height: 2 });
pixel.data.fill(245);
const png = PNG.sync.write(pixel);
let home: string, target: string, source: string, ctx: PluginContext, identity: string;
let changes: number;
let references: () => string[];

function write(key: string, bytes: string | Buffer = png) {
  const file = path.join(source, key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}
function call(route: string, body: unknown = {}, signal = new AbortController().signal) {
  return routes.get(route)!.handler({
    method: route.split(' ')[0]!, path: '', params: { id }, query: { limit: '100' }, headers: {}, body, signal,
  });
}
const add = (overrides: Record<string, unknown> = {}, signal?: AbortSignal) =>
  call('POST /datasets/:id/add-folder', { identity, sourcePath: source, ...overrides }, signal);
async function details() {
  const result = await call('GET /datasets/:id');
  expect(result.status ?? 200).toBe(200);
  return result.body as Details & { page: { items: MediaRow[] } };
}

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-add-folder-'));
  target = path.join(home, 'datasets', id);
  source = path.join(home, '样例 A');
  fs.mkdirSync(source);
  changes = 0;
  references = () => [];
  ctx = {
    pluginId: 'stelaxis.dataset-studio', appDataRoot: home, dataDir: path.join(home, 'data'),
    settings: { get: (_key: string, fallback: unknown) => fallback }, subscriptions: [],
    events: { emit: (event: { type: string }) => { if (event.type === 'dataset.changed') changes++; } },
    registry: {
      listResourceRefs: async () => references().map(refLabel => ({ refLabel })),
      registerDatasetProvider: () => {},
    },
    registerRoute: (route: PluginRouteDefinition) => routes.set(route.method + ' ' + route.path, route),
    registerDiagnostic: () => {},
  } as unknown as PluginContext;
  await plugin.activate(ctx);
  expect(await call('POST /datasets', { title: id })).toMatchObject({ status: 201, body: { id } });
  identity = (await details()).dataset.removalKey!;
  expect(identity).toMatch(/^[a-f0-9]{64}$/);
  changes = 0;
});
afterEach(async () => {
  for (const sub of ctx.subscriptions) await sub.dispose();
  routes.clear();
  if (path.dirname(fs.realpathSync.native(home)) !== fs.realpathSync.native(os.tmpdir()) ||
      !path.basename(home).startsWith('stelaxis-add-folder-')) throw new Error('unexpected fixture path');
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

it('recovers from duplicate album names and refreshes the same album with paired media and matching captions', async () => {
  expect(await call('POST /datasets', { title: id })).toMatchObject({ status: 409, body: { error: '同名相册已存在' } });
  expect(await call('POST /datasets', { title: ' 另一个相册 ' })).toMatchObject({ status: 201, body: { id: '另一个相册' } });
  expect(changes).toBe(1);
  write('source/01.png'); write('target/01.png'); write('captions/01.txt', 'pair');
  write('photo.png'); write('photo.txt', '标签一，标签二');
  write('other.txt', 'unrelated'); write('hidden.json', '{}'); write('_已移除/old.png'); write('.cache/old.png');
  expect(await add({ sourcePath: '"' + source + '"' })).toMatchObject({ status: 201, body: { id, folder: '样例 A', count: 2 } });
  expect(changes).toBe(2);
  const info = await details();
  expect(info.summary.total).toBe(2);
  expect(info.page.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'pair', filename: '样例 A/source/01.png', peer: '样例 A/target/01.png', caption: 'pair' }),
    expect.objectContaining({ kind: 'image', filename: '样例 A/photo.png', caption: '标签一，标签二' }),
  ]));
  expect(fs.readFileSync(path.join(source, 'photo.png'))).toEqual(png);
  expect(fs.readdirSync(path.join(home, 'datasets', '另一个相册'))).toEqual([]);
  for (const name of ['other.txt', 'hidden.json', '_已移除', '.cache'])
    expect(fs.existsSync(path.join(target, '样例 A', name))).toBe(false);
});

it('never replaces existing files and accepts a different destination on retry', async () => {
  fs.writeFileSync(path.join(target, 'photo.png'), png);
  fs.writeFileSync(path.join(target, '样例 A'), 'keep');
  const caption = 'a'.repeat(300_000) + '末尾';
  write('photo.png'); write('photo.txt', caption);
  expect(await add()).toMatchObject({ status: 409, body: { error: expect.stringContaining('同名') } });
  expect(changes).toBe(0);
  expect(await add({ folder: '补充' })).toMatchObject({ status: 201, body: { count: 1, folder: '补充' } });
  expect(await add({ folder: '补充' })).toMatchObject({ status: 409 });
  expect(fs.readFileSync(path.join(target, '样例 A'), 'utf8')).toBe('keep');
  expect(fs.readFileSync(path.join(target, 'photo.png'))).toEqual(png);
  expect(fs.readFileSync(path.join(target, '补充/photo.txt'), 'utf8')).toBe(caption);
  expect(changes).toBe(1);
});

it('blocks invalid, nested, empty, stale and oversized inputs without changing the target', async () => {
  expect((await add()).body).toMatchObject({ error: expect.stringContaining('没有找到') });
  write('a.png');
  for (const sourcePath of [home, path.dirname(target), target, path.join(target, 'child'), './relative'])
    expect((await add({ sourcePath, folder: 'test' })).status).toBeGreaterThanOrEqual(400);
  for (const folder of ['../outside', '_已移除', '.tmp', 'source', 'target', 'captions', 'CON'])
    expect((await add({ folder })).status).toBeGreaterThanOrEqual(400);
  expect((await add({ identity: '0'.repeat(64) })).status).toBe(409);
  expect((await add({ mode: 'link' })).status).toBe(400);
  write('a.txt', Buffer.alloc(MAX_CAPTION_BYTES + 1));
  expect((await add()).body).toMatchObject({ error: expect.stringContaining('2 MiB') });
  expect(fs.readdirSync(target)).toEqual([]);
  expect(changes).toBe(0);
});

it('rejects linked inputs and does not copy through a junction album', async () => {
  write('inside.png');
  const external = path.join(home, 'external');
  fs.mkdirSync(external);
  const link = path.join(source, 'link');
  fs.symlinkSync(external, link, process.platform === 'win32' ? 'junction' : 'dir');
  expect((await add()).body).toMatchObject({ error: expect.stringContaining('链接') });
  fs.unlinkSync(link);
  fs.renameSync(target, path.join(home, 'original'));
  fs.symlinkSync(external, target, process.platform === 'win32' ? 'junction' : 'dir');
  const linked = await details();
  expect(linked.dataset.importMode).toBe('junction');
  expect((await add({ identity: linked.dataset.removalKey })).status).toBe(409);
  expect(fs.readdirSync(external)).toEqual([]);
  expect(changes).toBe(0);
});

it('does not publish into a different album placed at the same path while copying', async () => {
  write('a.png');
  let checks = 0;
  const original = path.join(home, 'original');
  references = () => {
    if (++checks === 2) {
      fs.renameSync(target, original);
      fs.mkdirSync(target);
    }
    return [];
  };
  expect((await add()).status).toBe(409);
  expect(fs.readdirSync(original)).toEqual([]);
  expect(fs.readdirSync(target)).toEqual([]);
  expect(fs.readdirSync(path.dirname(target))).toEqual([id]);
  expect(changes).toBe(0);
});

it('rechecks training references and cancellation before publish, leaving no staged files', async () => {
  write('a.png');
  let checks = 0;
  references = () => ++checks === 2 ? ['训练一'] : [];
  expect((await add()).body).toMatchObject({ error: expect.stringContaining('训练一') });
  expect(checks).toBe(2);
  checks = 0;
  const ctrl = new AbortController();
  references = () => { if (++checks === 2) ctrl.abort(); return []; };
  expect((await add({}, ctrl.signal)).status).toBeGreaterThanOrEqual(400);
  expect(checks).toBe(2);
  expect(fs.readdirSync(target)).toEqual([]);
  expect(fs.readdirSync(path.dirname(target))).toEqual([id]);
  expect(changes).toBe(0);
});
