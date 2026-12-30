import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { measureWebEntry } from '../../../scripts/measure-web-entry.mjs';

it('measures entry, first paint and transitively shared chunks once while excluding lazy imports', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stelaxis-web-entry-'));
  try {
    const html = `<script src='/first-paint.js'></script>
      <script type="module" src="/assets/main.js"></script>
      <link href="/assets/runtime.js" rel="modulepreload">`;
    const files = {
      'first-paint.js': 'startup();',
      'assets/main.js': 'dashboard();',
      'assets/runtime.js': 'renderer();',
      'assets/shared.js': 'shared();',
      'assets/visitor.js': 'optional();',
    };
    const manifest = {
      'index.html': { file: 'assets/main.js', imports: ['runtime'], dynamicImports: ['visitor'] },
      runtime: { file: 'assets/runtime.js', imports: ['shared'] },
      shared: { file: 'assets/shared.js' },
      visitor: { file: 'assets/visitor.js', imports: ['runtime'] },
    };
    await fs.mkdir(path.join(root, 'assets'));
    await fs.mkdir(path.join(root, '.vite'));
    await fs.writeFile(path.join(root, '.vite/manifest.json'), JSON.stringify(manifest));
    await fs.writeFile(path.join(root, 'index.html'), html);
    await Promise.all(Object.entries(files).map(([file, bytes]) => fs.writeFile(path.join(root, file), bytes)));
    const measured = measureWebEntry(root);
    const expected = Object.entries(files).slice(0, -1).map(([file, contents]) => ({
      file, gzipBytes: gzipSync(contents, { level: 9 }).length,
    }));
    expect(measured.chunks).toEqual(expected);
    expect(measured.totalGzipBytes).toBe(expected.reduce((sum, chunk) => sum + chunk.gzipBytes, 0));
    expect(measured.targetMet).toBe(true);
    await fs.rm(path.join(root, 'assets/shared.js'));
    expect(() => measureWebEntry(root)).toThrow();
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
