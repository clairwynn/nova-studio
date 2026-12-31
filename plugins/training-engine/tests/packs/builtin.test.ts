import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { ModelPackStore } from '../../src/packs/packStore.js';
import { bundleRuntimeAsync } from '../../src/runtime/bundle.js';
import { fixture } from './fixtures.js';

it('indexes the actual installed source of the three requested families, with no model execution', async () => {
  const env = fixture();
  try {
    const builtinDir = path.resolve(__dirname, '../../runtime/stelaxis_train/model_packs/builtin');
    const store = new ModelPackStore({ ...env.options, builtinDir });
    const catalog = await store.listModelPacks();
    expect(catalog.map((meta) => meta.id)).toEqual(['anima', 'krea2', 'moss_image']);
    for (const meta of catalog) {
      expect(meta).toMatchObject({
        family: meta.id, modality: 'image', alignment: 16, entryModule: 'adapter.py', isBuiltin: true,
      });
      expect(meta.estimatedSecPerStepL4).toBeGreaterThan(0);
      expect(meta.variants?.length).toBeGreaterThan(0);
      expect(meta.assets.map((asset) => asset.role)).toEqual(['repo', 'transformer', 'text_encoder', 'vae']);
      for (const asset of meta.assets) {
        expect(asset.sourceType).toBe('huggingface');
        expect(asset.precision).toBe('bf16');
        expect(asset.approxBytes).toBeGreaterThan(0);
        if (asset.role !== 'repo') expect(asset.expectedFilename).toMatch(/\.safetensors$/);
      }
      const snapshot = store.resolveForTrainingSync(meta.id);
      const adapter = snapshot.contents.get('adapter.py')?.toString('utf8');
      expect(adapter).toContain('class Pack(BaseModelPack)');
      expect(adapter).toContain('pack_id = "' + meta.id + '"');
      expect(snapshot.contents.get('__init__.py')?.toString('utf8')).toContain('from .adapter import Pack');
      expect(snapshot.source.kind).toBe('builtin');
      expect(snapshot.approved).toBe(true);
      expect(snapshot.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(snapshot.files.map((item) => item.path)).toEqual(expect.arrayContaining([
        'pack.json', 'README.md', 'adapter.py', '__init__.py',
      ]));
    }
    expect(env.events.emit).not.toHaveBeenCalled();
  } finally { env.dispose(); }
});

it.each(['anima', 'krea2', 'moss_image'])('transports the real runtime and only the selected %s adapter', async (id) => {
  const env = fixture();
  try {
    const root = path.resolve(__dirname, '../..');
    const prefix = 'stelaxis_train/model_packs/builtin/';
    const builtinDir = path.join(root, 'runtime', prefix);
    const store = new ModelPackStore({ ...env.options, builtinDir });
    const { contents } = store.resolveForTrainingSync(id);
    const bundle = await bundleRuntimeAsync(root, { id, contents });
    const entries: { path: string; content: string }[] =
      JSON.parse(gunzipSync(Buffer.from(bundle.content, 'base64')).toString('utf8'));
    const names = entries.map((entry) => entry.path);
    expect(names).toHaveLength(bundle.files);
    expect(names).toEqual(expect.arrayContaining([
      'stelaxis_train/cli.py', 'stelaxis_train/trainer.py', 'stelaxis_train/data/media.py',
      prefix + id + '/pack.json', prefix + id + '/adapter.py',
    ]));
    expect(names.filter((name) => name.startsWith(prefix)).every((name) => name.startsWith(prefix + id + '/'))).toBe(true);
    const adapter = entries.find((entry) => entry.path === prefix + id + '/adapter.py')!;
    expect(Buffer.from(adapter.content, 'base64')).toEqual(contents.get('adapter.py'));
  } finally { env.dispose(); }
});

it('still rejects credential-shaped data in an adapter', async () => {
  const root = path.resolve(__dirname, '../..');
  const contents = new Map([
    ['pack.json', Buffer.from('{}')],
    ['adapter.py', Buffer.from('# ' + 'hf_' + '7'.repeat(32))],
  ]);
  await expect(bundleRuntimeAsync(root, { id: 'example', contents })).rejects.toThrow('运行时包含非公开内容');
});
