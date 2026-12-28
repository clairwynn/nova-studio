import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import AdmZip from 'adm-zip';
import { vi } from 'vitest';
import type { ModelPackMeta, ResourceReference } from '@stelaxis/plugin-sdk';
import { ModelPackStore, type GitArchiveAdapter } from '../../src/packs/packStore.js';

export function manifest(id = 'community_moss', family = 'moss_image'): ModelPackMeta {
  return {
    id, family, name: '离线模型包', version: '1.0.0', modality: 'image', defaultHardware: 'L4',
    dominantResolution: 1024, estimatedSecPerStepL4: null, entryModule: 'adapter.py',
    vram: {
      baseModelGb: 9, quantizedModelGb: 4, teOffloadSavingGb: 0, perBatch1024Gb: 2,
      rank32OverheadGb: 0.5, minVramGb: 12, targetVramGb: 24,
    },
    assets: [{ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/fake', requiresAuth: true }],
    defaults: { network: { rank: 8 } }, optionsSchema: { type: 'object' },
  };
}

export function contents(input: ModelPackMeta = manifest()) {
  return new Map<string, Buffer>([
    ['pack.json', Buffer.from(JSON.stringify(input))],
    ['README.md', Buffer.from('只用于离线单元测试。')],
    ['adapter.py', Buffer.from('raise RuntimeError("do not execute during inspection")\n')],
    ['lib/分词.py', Buffer.from('# additional module\n')],
  ]);
}

export function writeFixture(root: string, files: Map<string, Buffer>): void {
  for (const [name, bytes] of files) {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  }
}

export function zipFixture(files = contents(), prefix = ''): Buffer {
  const archive = new AdmZip();
  for (const [name, bytes] of files) archive.addFile(prefix + name, bytes);
  return archive.toBuffer();
}

export function fixture(git?: GitArchiveAdapter) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'stelaxis-pack-test-'));
  const builtinDir = path.join(root, 'builtin');
  const userDir = path.join(root, 'model-packs');
  const sourceDir = path.join(root, 'source');
  for (const id of ['moss_image', 'krea2', 'anima']) writeFixture(path.join(builtinDir, id), contents(manifest(id, id)));
  writeFixture(sourceDir, contents());
  const listResourceRefs = vi.fn(async (_type: string, _id: string): Promise<ResourceReference[]> => []);
  const events = { emit: vi.fn() };
  const options = { builtinDir, userDir, registry: { listResourceRefs }, events, git };
  const store = new ModelPackStore(options);
  const source = { kind: 'local_dir' as const, pathOrUrl: sourceDir };
  return {
    root, builtinDir, userDir, sourceDir, events, listResourceRefs, store, options, source,
    dispose() {
      const real = fs.realpathSync.native(root);
      if (path.dirname(real) !== parent || !path.basename(real).startsWith('stelaxis-pack-test-')) throw new Error('unexpected fixture path');
      fs.rmSync(real, { force: true, recursive: true, maxRetries: 2 });
    },
  };
}
