import fs from 'node:fs';
import path from 'node:path';
import type { Disposable } from '@stelaxis/plugin-sdk';

export function snapshotExternalServerRoot(sourcePath: string, userPluginsDir: string, pluginId: string): Disposable & { root: string } {
  const parent = fs.realpathSync(userPluginsDir);
  const original = fs.realpathSync(sourcePath);
  if (path.dirname(original) !== parent || !fs.lstatSync(sourcePath).isDirectory()) {
    throw new Error('外部插件运行目录不在用户插件根目录下');
  }
  // Relative ESM dependencies use the resolved filename as their cache key.
  // A URL query on the entry module alone does not refresh its dependencies.
  const workspace = fs.mkdtempSync(path.join(parent, '.runtime-'));
  const root = path.join(workspace, pluginId);
  const dispose = () => fs.rmSync(workspace, { recursive: true, force: true });
  try {
    fs.cpSync(original, root, { recursive: true, verbatimSymlinks: true });
    return { root, dispose };
  } catch (err) {
    dispose();
    throw err;
  }
}
