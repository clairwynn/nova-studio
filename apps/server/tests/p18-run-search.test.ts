import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { PluginManifestSchema, type RunRecord } from '@stelaxis/plugin-sdk';
import { createStelaxisServer } from '../src/app.js';

const manifest = (id: string) => ({
  id,
  name: '历史搜索替身',
  version: '1.0.0',
  category: 'workload',
  entry: { server: 'server.mjs', client: 'client.mjs' },
  contributes: { group: 'training', spotlight: { trainingCatalog: '/catalog' } },
});

function putPlugin(root: string, id: string) {
  const dir = path.join(root, 'plugins', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'stelaxis.plugin.json'), JSON.stringify(manifest(id)), 'utf8');
  fs.writeFileSync(path.join(dir, 'server.mjs'), 'export default { activate() {} };\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'client.mjs'), 'export default {};\n', 'utf8');
}

it('P18 validates declared Spotlight reads as routes inside the contributing plugin', () => {
  const testManifest = manifest('test.history-a');
  expect(PluginManifestSchema.parse(testManifest).contributes.spotlight).toEqual({ trainingCatalog: '/catalog' });
  for (const trainingCatalog of ['https://example.invalid/catalog', '//remote.test/path', '/../catalog', '/%2e/catalog', '/catalog?q=x']) {
    expect(PluginManifestSchema.safeParse({
      ...testManifest,
      contributes: { group: 'training', spotlight: { trainingCatalog } },
    }).success).toBe(false);
  }
  expect(PluginManifestSchema.safeParse({ ...testManifest, entry: { client: 'client.mjs' } }).success).toBe(false);
});

it('P18 searches training older than the list limit by title and exact ID without exposing run configuration', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p18-run-search-'));
  const main = 'test.history-a';
  const other = 'test.history-b';
  putPlugin(root, main);
  putPlugin(root, other);
  const ctx = await createStelaxisServer({ rootDir: root, dataDir: path.join(root, 'data') });

  function seed(id: string, pluginId: string, title: string, startedAt: number, kind: RunRecord['kind'] = 'train') {
    ctx.runs.createRun({ id, pluginId, title, kind, status: 'completed', providerId: 'offline', session: null, config: {}, metrics: {}, autoStop: false });
    ctx.db.db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(startedAt, id);
  }

  async function search(query: string, pluginId = main) {
    const url = '/api/ui/run-search?' + new URLSearchParams({ pluginId, q: query, limit: '30' });
    const result = await ctx.app.inject({ url, headers: { host: '127.0.0.1:8675' } });
    expect(result.statusCode).toBe(200);
    return result.json<{ runs: Array<{ id: string; title: string; startedAt: number }> }>().runs;
  }

  try {
    await ctx.plugins.discoverAndLoadAll();
    expect(ctx.plugins.getPlugin(main)?.status).toBe('active');
    seed('old-a', main, '同名历史任务', 1);
    seed('old-b', main, '同名历史任务', 2);
    seed('old-foreign', other, '同名历史任务', 3);
    seed('old-comfy', main, '同名历史任务', 4, 'comfyui');
    for (let index = 0; index < 203; index += 1) seed('new-' + index, main, '同名历史任务 最近记录 ' + index, 100 + index);

    const recent = await ctx.app.inject({
      url: '/api/core/runs?kind=train&pluginId=' + main + '&limit=999',
      headers: { host: '127.0.0.1:8675' },
    });
    const recentRuns = recent.json<{ runs: RunRecord[] }>().runs;
    expect(recentRuns).toHaveLength(200);
    expect(recentRuns.some((run) => run.id === 'old-a')).toBe(false);
    const hits = await search('同名历史任务');
    expect(hits).toHaveLength(30);
    expect(hits.some((run) => run.id === 'old-comfy' || run.id === 'old-foreign')).toBe(false);
    expect(hits.slice(0, 2)).toEqual([
      { id: 'old-b', title: '同名历史任务', startedAt: 2 },
      { id: 'old-a', title: '同名历史任务', startedAt: 1 },
    ]);
    expect(await search('old-a')).toEqual([{ id: 'old-a', title: '同名历史任务', startedAt: 1 }]);
    expect(await search('%')).toEqual([]);
    seed('match-track', main, 'Project v2', 50);
    seed('recent-track', main, 'Other Project', 999);
    expect((await search('proj')).map(row => row.id)).toEqual(['match-track', 'recent-track']);
    expect((await search('track')).map(row => row.id)).toEqual(['recent-track', 'match-track']);
    expect(await search('同名历史任务', other)).toEqual([{ id: 'old-foreign', title: '同名历史任务', startedAt: 3 }]);

    const exact = await ctx.app.inject({ url: '/api/core/runs/old-b', headers: { host: '127.0.0.1:8675' } });
    expect(exact.json<{ run: RunRecord }>().run.id).toBe('old-b');
    await ctx.plugins.disablePlugin(main);
    expect(await search('old-a')).toEqual([]);
    await ctx.plugins.enablePlugin(main);
    expect((await search('old-a'))[0]?.id).toBe('old-a');
  } finally {
    await ctx.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
