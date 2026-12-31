import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { trainingFiles, trainingRoot } from '../../../scripts/lib/desktop-plugin-resources.mjs';

it('covers the actual Python runtime and built-in manifests in the desktop allowlist', () => {
  const project = fileURLToPath(new URL('../../..', import.meta.url));
  const dir = path.join(project, trainingRoot);
  const actual: string[] = [];
  function visit(folder: string) {
    for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
      if (item.name === '__pycache__' || item.name.startsWith('.')) continue;
      const file = path.join(folder, item.name);
      if (item.isSymbolicLink()) throw new Error('Linked source in training runtime');
      if (item.isDirectory()) visit(file);
      else if (item.isFile() && (item.name.endsWith('.py') || ['pyproject.toml', 'pack.json', 'README.md'].includes(item.name))) {
        actual.push(path.relative(dir, file).split(path.sep).join('/'));
      }
    }
  }
  visit(dir);
  expect(actual).toEqual(expect.arrayContaining(['model_packs/custom_source.py', 'optimizers/adafactor.py']));
  expect([...trainingFiles].sort()).toEqual(actual.sort());
});
