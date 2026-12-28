import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const projectDir = fileURLToPath(new URL('.', import.meta.url));
const stelaxisRoot = path.resolve(process.env.STELAXIS_DEV_ROOT || process.cwd());
const buildScript = path.join(stelaxisRoot, 'scripts', 'build-plugins.mjs');

if (!existsSync(buildScript) || !existsSync(path.join(stelaxisRoot, 'packages', 'plugin-sdk', 'package.json'))) {
  throw new Error('run from the Stelaxis source directory or set STELAXIS_DEV_ROOT to that directory');
}

export const hostBuildScript = pathToFileURL(buildScript).href;
export const sdkRuntime = path.join(stelaxisRoot, 'packages', 'plugin-sdk', 'dist', 'index.js');
export const requireTool = createRequire(path.join(stelaxisRoot, 'package.json'));
