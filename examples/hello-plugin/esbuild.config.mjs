import { existsSync } from 'node:fs';
import { hostBuildScript, projectDir, requireTool, sdkRuntime } from './toolchain.mjs';

const { hostExternalsPlugin } = await import(hostBuildScript);
const { build } = requireTool('esbuild');

const sdkRuntimePlugin = {
  name: 'stelaxis-sdk-runtime',
  setup(builder) {
    builder.onResolve({ filter: /^@stelaxis\/plugin-sdk$/ }, () => (
      existsSync(sdkRuntime)
        ? { path: sdkRuntime }
        : { errors: [{ text: 'Build the Stelaxis workspace packages with pnpm build:packages before using SDK runtime exports.' }] }
    ));
  },
};

const sharedOptions = {
  absWorkingDir: projectDir,
  format: 'esm',
  bundle: true,
  minifyWhitespace: true,
  legalComments: 'eof',
};

await build({
  ...sharedOptions,
  entryPoints: ['src/server.ts'],
  outfile: 'dist/server.mjs',
  platform: 'node',
  target: 'node24',
  external: ['node:*'],
  plugins: [sdkRuntimePlugin],
});

await build({
  ...sharedOptions,
  entryPoints: ['src/client.tsx'],
  outfile: 'dist/client.mjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  plugins: [hostExternalsPlugin, sdkRuntimePlugin],
});
