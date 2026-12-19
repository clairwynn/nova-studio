import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'packages/**/tests/**/*.test.ts',
      'apps/**/tests/**/*.test.ts',
      'plugins/**/tests/**/*.test.ts',
    ],
    globals: false,
    testTimeout: 15_000,
  },
});
