import path from 'node:path';
import { requireTool } from './toolchain.mjs';

const vitestRoot = path.dirname(requireTool.resolve('vitest/package.json'));

export default {
  resolve: { alias: { vitest: path.join(vitestRoot, 'dist', 'index.js') } },
  test: { environment: 'node', include: ['tests/**/*.test.ts'], maxWorkers: 1, minWorkers: 1 },
};
