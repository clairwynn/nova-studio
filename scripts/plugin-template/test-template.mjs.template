import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { projectDir, requireTool } from './toolchain.mjs';

const entry = path.join(path.dirname(requireTool.resolve('vitest/package.json')), 'vitest.mjs');
const config = path.join(projectDir, 'vitest.config.mjs');
const run = spawnSync(process.execPath, [entry, 'run', '--root', projectDir, '--config', config], { stdio: 'inherit' });
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
