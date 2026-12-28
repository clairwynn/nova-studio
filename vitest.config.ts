import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Exercise final ESM files with Node's own loader, including cache-busting reload queries.
    // Re-transforming full bundles for each isolated topology retains many copies in Vite.
    server: { deps: {
      external: [/\/stelaxis-p17-real-linkage-[^/]+\/[^/]+\/plugins\/[a-z0-9-]+\/dist\/server\.mjs(?:\?.*)?$/],
    } },
    include: [
      'packages/**/tests/**/*.test.ts',
      'apps/**/tests/**/*.test.ts',
      'plugins/**/tests/**/*.test.ts',
    ],
    globals: false,
    testTimeout: 15_000,
  },
});
