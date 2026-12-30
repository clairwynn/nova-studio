import path from 'node:path';
import { expect, it } from 'vitest';
import { ModelPackStore } from '../../src/packs/packStore.js';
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
