#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildPluginEntry } from './build-plugins.mjs';
import {
  NODE_RELEASE, planDesktopAssets, readJsonFile, relativeModuleSpecifier, requireAsset, shaFile,
  validateNodeRelease, verifyDesktopBundle, verifyDesktopPluginEntry,
} from './lib/desktop-runtime-assets.mjs';
import { atomicRuntime, checkedOutput, inspectStage, stagePackageMarker, writeRuntimeFile } from './lib/desktop-runtime-publish.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultOutput = path.join(projectRoot, 'apps/desktop/src-tauri/resources/runtime');
const serverEntry = 'apps/server/src/index.ts';
const serverProduct = 'apps/server/dist/index.js';
const zodProduct = 'modules/zod.mjs';
const usage = '用法: node scripts/stage-desktop-resources.mjs --node-dir <Node 24.21.0 Windows x64 目录> [--output <runtime目录>] [--json]';

function argumentsFor(args) {
  return parseArgs({
    args: args[0] === '--' ? args.slice(1) : args,
    options: {
      'node-dir': { type: 'string' },
      output: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  }).values;
}

async function stageSharedZod(stage, build) {
  const sdkEntry = requireAsset(projectRoot, 'packages/plugin-sdk/dist/index.js');
  const packageFile = createRequire(sdkEntry).resolve('zod/package.json');
  const packageDir = fs.realpathSync(path.dirname(packageFile));
  const manifest = readJsonFile(packageFile, 'SDK zod/package.json');
  const esm = manifest.exports?.['.']?.import;
  if (manifest.name !== 'zod' || manifest.type !== 'module' || manifest.license !== 'MIT'
      || typeof manifest.version !== 'string' || typeof esm !== 'string' || !esm.startsWith('./')) {
    throw new Error('SDK 的 Zod 依赖缺少有效的 ESM 入口或许可');
  }

  const sourceRealPath = fs.realpathSync(requireAsset(packageDir, esm.slice(2)));
  const license = fs.readFileSync(requireAsset(packageDir, 'LICENSE'), 'utf8').trimEnd();
  const { metafile } = await build({
    absWorkingDir: projectRoot,
    stdin: {
      contents: "export { default } from 'zod'; export * from 'zod';",
      resolveDir: path.dirname(sdkEntry),
      sourcefile: 'stelaxis-runtime-zod-entry.mjs',
      loader: 'js',
    },
    outfile: path.join(stage, zodProduct),
    bundle: true,
    minifyWhitespace: true,
    metafile: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    legalComments: 'inline',
    banner: { js: license.split(/\r?\n/).map((line) => '// ' + line).join('\n') },
  });
  const verified = verifyDesktopBundle(projectRoot, stage, zodProduct, metafile);
  const usesExpectedSource = Object.keys(metafile.inputs).some((input) =>
    path.basename(input) === path.basename(sourceRealPath)
    && fs.realpathSync(path.resolve(projectRoot, input)) === sourceRealPath);
  if (!usesExpectedSource || !['default', 'z', 'ZodError'].every((name) => verified.exports.includes(name))) {
    throw new Error('桌面共享 Zod 的输入身份或导出不符');
  }

  const report = { file: zodProduct, package: manifest.name, version: manifest.version, sha256: await shaFile(verified.product) };
  return { sourceRealPath, product: verified.product, report };
}

function useSharedZod(output, shared) {
  const skip = Symbol('original Zod resolution');
  const specifier = relativeModuleSpecifier(output, shared.product);
  return {
    name: 'stelaxis-desktop-shared-zod',
    setup(build) {
      build.onResolve({ filter: /^zod$/ }, async (args) => {
        if (args.pluginData === skip || args.kind !== 'import-statement' || Object.keys(args.with ?? {}).length) return;
        const resolved = await build.resolve(args.path, {
          importer: args.importer,
          namespace: args.namespace,
          resolveDir: args.resolveDir,
          kind: args.kind,
          with: args.with,
          pluginData: skip,
        });
        if (!resolved.errors.length && !resolved.external && !resolved.suffix && resolved.namespace === 'file'
            && fs.realpathSync(resolved.path) === shared.sourceRealPath) {
          return { path: specifier, external: true };
        }
      });
    },
  };
}

async function stageServer(stage, build, shared) {
  const output = path.join(stage, serverProduct);
  const { metafile } = await build({
    absWorkingDir: projectRoot,
    entryPoints: [serverEntry],
    outfile: output,
    metafile: true,
    bundle: true,
    minify: true,
    sourcemap: false,
    legalComments: 'inline',
    format: 'esm',
    platform: 'node',
    target: 'node24',
    external: ['node:*'],
    plugins: [useSharedZod(output, shared)],
    banner: {
      js: "import { createRequire as __stelaxisCreateRequire } from 'node:module'; const require = __stelaxisCreateRequire(import.meta.url);",
    },
  });
  const verified = verifyDesktopBundle(projectRoot, stage, serverProduct, metafile, {
    source: serverEntry, shared: zodProduct, allowNode: true,
  });
  if (!verified.usesSharedModule) throw new Error('桌面微内核未链接已校验的共享 Zod');
  return { file: serverProduct, sha256: await shaFile(verified.product), sharedModules: [zodProduct] };
}

async function stagePluginEntries(stage, plannedEntries, shared) {
  const entries = [];
  for (const entry of plannedEntries) {
    const output = path.join(stage, entry.file);
    const server = entry.role === 'server';
    const { metafile } = await buildPluginEntry({
      role: entry.role,
      source: requireAsset(projectRoot, entry.source),
      output,
      manifest: { id: entry.id, version: entry.version },
    }, {
      projectRoot,
      sourcemap: false,
      minifyServerWhitespace: server,
      ...(server && { serverPlugins: [useSharedZod(output, shared)] }),
    });
    entries.push(await verifyDesktopPluginEntry(projectRoot, stage, entry, metafile, zodProduct));
  }
  return entries;
}

async function main() {
  const args = argumentsFor(process.argv.slice(2));
  if (args.help) {
    console.log(usage);
    return;
  }
  const input = args['node-dir'] ?? process.env.STELAXIS_NODE_RUNTIME_DIR;
  if (!input) throw new Error(usage + '\n或设置 STELAXIS_NODE_RUNTIME_DIR');
  const nodeDir = path.resolve(input);
  if (fs.lstatSync(nodeDir).isSymbolicLink() || !fs.statSync(nodeDir).isDirectory()) throw new Error('需要真实的 Node 分发目录');
  const sdk = await import('../packages/plugin-sdk/dist/index.js');
  const project = readJsonFile(requireAsset(projectRoot, 'package.json'), 'package.json');
  if (typeof project.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(project.version)) throw new Error('主应用版本无效');
  const { assets: resources, pluginEntries } = planDesktopAssets(projectRoot, sdk);
  for (const [key, source] of await validateNodeRelease(nodeDir)) resources.set(key, source);
  const output = checkedOutput(args.output ?? defaultOutput);
  const expected = new Set([...resources.keys(), 'package.json', serverProduct, zodProduct, ...pluginEntries.map((entry) => entry.file)]);
  const localUsername = process.env.USERNAME;
  const sensitive = [projectRoot, nodeDir, os.homedir()];
  if (localUsername && !/^(?:administrator|system|user|owner)$/i.test(localUsername)) sensitive.push(localUsername);

  const staged = await atomicRuntime(output, async (stage) => {
    stagePackageMarker(stage, project.version);
    for (const [key, source] of resources) writeRuntimeFile(stage, key, source);
    const { build } = await import('esbuild');
    const shared = await stageSharedZod(stage, build);
    const builtServer = await stageServer(stage, build, shared);
    const compiledEntries = await stagePluginEntries(stage, pluginEntries, shared);
    const [nodeHash, licenseHash, zodHash] = await Promise.all([
      shaFile(path.join(stage, 'node.exe')), shaFile(path.join(stage, 'NODE-LICENSE.txt')), shaFile(requireAsset(stage, zodProduct)),
    ]);
    if (nodeHash !== NODE_RELEASE.sha256 || licenseHash !== NODE_RELEASE.licenseSha256) throw new Error('Node 分发资源复制后字节不一致');
    if (zodHash !== shared.report.sha256) throw new Error('桌面共享 Zod 在暂存期间发生变更');
    return {
      files: inspectStage(stage, expected, sensitive),
      serverEntry: builtServer,
      pluginEntries: compiledEntries,
      sharedModules: [shared.report],
    };
  });
  const report = { ok: true, version: project.version, output, ...staged, node: NODE_RELEASE };
  if (args.json) console.log(JSON.stringify(report));
  else console.log('[stage-desktop] 已隔离发布 ' + staged.files.length + ' 个资源到 ' + output);
}

main().catch((error) => {
  console.error('[stage-desktop] 失败:', error?.message ?? String(error));
  process.exitCode = 1;
});
