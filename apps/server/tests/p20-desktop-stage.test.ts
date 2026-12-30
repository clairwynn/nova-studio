import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as sdk from '../../../packages/plugin-sdk/src/index.js';
import { planDesktopAssets, validateNodeRelease, verifyDesktopBundle, verifyDesktopPluginEntry } from '../../../scripts/lib/desktop-runtime-assets.mjs';
import { atomicRuntime, checkedOutput, inspectStage, stagePackageMarker, writeRuntimeFile } from '../../../scripts/lib/desktop-runtime-publish.mjs';

const project = fileURLToPath(new URL('../../..', import.meta.url));
const { buildPluginEntry } = createRequire(import.meta.url)('../../../scripts/build-plugins.mjs');
import { trainingRoot, trainingFiles, codecs } from '../../../scripts/lib/desktop-plugin-resources.mjs';
const names = [
  'dataset-collector', 'dataset-tagger', 'training-engine',
  'dataset-studio', 'provider-colab',
  'storage-cloud', 'trainer-studio', 'workflow-automation', 'workload-comfyui',
];
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'p20-stage-test-'));
});

afterEach(() => {
  if (path.dirname(fs.realpathSync(root)) !== fs.realpathSync(os.tmpdir()) || !path.basename(root).startsWith('p20-stage-test-')) {
    throw new Error('Fixture outside its isolated temporary root');
  }
  fs.rmSync(root, { recursive: true });
});

function write(relative: string, contents: string) {
  const disk = path.join(root, relative);
  fs.mkdirSync(path.dirname(disk), { recursive: true });
  fs.writeFileSync(disk, contents);
}

function fixture() {
  for (const file of trainingFiles) write(trainingRoot + '/' + file, 'fixture source');
  const dep = 'plugins/dataset-studio/node_modules/@jsquash/webp/';
  for (const file of ['package.json', ...Object.keys(codecs)]) {
    const full = path.join(root, dep, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.copyFileSync(path.join(project, dep, file), full);
  }
  for (const name of names) {
    const rel = 'plugins/' + name + '/stelaxis.plugin.json';
    const json = fs.readFileSync(path.join(project, rel), 'utf8');
    write(rel, json);
    const manifest = JSON.parse(json);
    for (const entry of Object.values(manifest.entry)) {
      write(path.join('plugins', name, String(entry)), 'export const staleEntry = true;\n');
    }
    write('plugins/' + name + '/src/server.ts', 'export const currentEntry = "server";\n');
    if (manifest.entry.client) {
      const clientFile = name === 'dataset-studio' ? 'client.tsx' : 'client.ts';
      write('plugins/' + name + '/src/' + clientFile, 'export const currentEntry = "client";\n');
    }
  }
  for (const location of ['plugins/provider-colab/scripts']) {
    for (const entry of fs.readdirSync(path.join(project, location), { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name === '__pycache__') continue;
      const rel = location + '/' + entry.name;
      write(rel, fs.readFileSync(path.join(project, rel), 'utf8'));
    }
  }
  write('LICENSE', 'test license\n');
  write('THIRD-PARTY-NOTICES.md', 'test credits\n');
  write('scripts/stelaxis-ctl.mjs', 'export {};\n');
  write('scripts/stelaxis-mcp.mjs', 'export {};\n');
  write('scripts/lib/control-target.mjs', 'export {};\n');
  write('apps/server/src/index.ts', 'export {};\n');
  write('apps/server/dist/index.js', 'export {};\n');
  write('apps/web/dist/first-paint.js', 'document.documentElement.classList.remove("dark");');
  write('apps/web/dist/stelaxis.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  write('apps/web/dist/index.html', '<script type="module" src="/assets/index-AbcDefG8.js"></script>');
  write('apps/web/dist/assets/index-AbcDefG8.js', 'import("./chunk-BcaGefD3.js");\n');
  write('apps/web/dist/assets/chunk-BcaGefD3.js', 'export const ok = true;\n');
}

describe('P20 desktop runtime staging boundary', () => {
  it('requires all official manifests, bundles, model packs and verified WebP codecs', () => {
    fixture();
    write('plugins/provider-colab/dist/server.mjs.map', 'fixture debug map');
    write('plugins/provider-colab/.env', 'synthetic marker');
    write('plugins/provider-colab/node_modules/unrelated/index.js', 'unmanaged dependency');
    write('apps/web/dist/assets/debug-Fixture1.js', 'unpublished debug asset');
    write('apps/web/dist/fixture.sqlite', 'unpublished test data');
    const { assets, pluginEntries } = planDesktopAssets(root, sdk);
    const files = [...assets.keys()];
    expect(files.filter((name) => name.endsWith('/stelaxis.plugin.json'))).toHaveLength(names.length);
    expect(files.filter((name) => /\/dist\/(client|server)\.mjs$/.test(name))).toEqual([]);
    expect(pluginEntries.filter(({ role }) => role === 'server')).toHaveLength(names.length);
    expect(pluginEntries.filter(({ role }) => role === 'client')).toHaveLength(names.length);
    for (const { file, id, manifestFile, role, source, version } of pluginEntries) {
      const manifest = JSON.parse(fs.readFileSync(path.join(root, manifestFile), 'utf8'));
      expect({ id, version }).toEqual({ id: manifest.id, version: manifest.version });
      expect(file).toBe(path.posix.join(path.posix.dirname(manifestFile), manifest.entry[role]));
      expect(source).toMatch(new RegExp('/src/' + role + '\\.tsx?$'));
    }
    const provider = files.filter(name => name.includes('provider-colab/scripts/') && name.endsWith('.py'));
    expect(provider.map(name => path.posix.basename(name)).sort()).toEqual([
      'colab_patch_templates.py', 'patch_colab_cli.py', 'stelaxis_account_cloud.py', 'stelaxis_account_helper.py', 'stelaxis_account_ops.py',
      'stelaxis_account_vault.py', 'stelaxis_bound_alloc.py', 'stelaxis_drive_mount.py', 'stelaxis_proxy_guard.py',
      'stelaxis_watchdog.py', 'stelaxis_wsl_proxy_bridge.py',
    ]);
    expect(files.filter((name) => name.endsWith('/pack.json'))).toHaveLength(3);
    expect(files.filter((name) => name.endsWith('.wasm'))).toHaveLength(3);
    expect(files.filter((name) => name.startsWith(trainingRoot+'/'))).toHaveLength(trainingFiles.length);
    expect(files.filter((name) => name.includes('/profiles/'))).toHaveLength(0);
    expect(files.some((name) => /\.map|\.env|node_modules|debug-Fixture|\.sqlite/.test(name))).toBe(false);
  });

  it('fails on missing current entry sources even when old bundles are present, and on missing required assets', () => {
    fixture();
    for (const rel of [
      'plugins/training-engine/stelaxis.plugin.json',
      'plugins/dataset-studio/src/client.tsx',
      trainingRoot + '/data/cache.py',
      trainingRoot + '/model_packs/builtin/anima/adapter.py',
      'plugins/dataset-studio/node_modules/@jsquash/webp/codec/dec/webp_dec.wasm',
      'plugins/dataset-tagger/src/server.ts',
      'plugins/provider-colab/scripts/stelaxis_bound_alloc.py',
      'plugins/provider-colab/scripts/stelaxis_account_vault.py',
      'plugins/provider-colab/scripts/stelaxis_account_ops.py',
      'plugins/provider-colab/scripts/stelaxis_account_cloud.py',
      trainingRoot+'/model_packs/builtin/moss_image/pack.json',
      'THIRD-PARTY-NOTICES.md',
      'apps/web/dist/assets/chunk-BcaGefD3.js',
      'apps/web/dist/first-paint.js',
      'apps/web/dist/stelaxis.svg',
    ]) {
      const target = path.join(root, rel);
      const contents = fs.readFileSync(target);
      fs.unlinkSync(target);
      try { expect(() => planDesktopAssets(root, sdk)).toThrow(/缺少|缺失/); } finally { fs.writeFileSync(target, contents); }
    }
  });

  it('fails when a manifest silently drops an expected client or a published folder is a junction', () => {
    fixture();
    const rel = 'plugins/provider-colab/stelaxis.plugin.json';
    const raw = fs.readFileSync(path.join(root, rel), 'utf8');
    const manifest = JSON.parse(raw);
    write(rel, JSON.stringify({ ...manifest, apiVersion: '2' }));
    expect(() => planDesktopAssets(root, sdk)).toThrow(/清单/);
    delete manifest.entry.client;
    write(rel, JSON.stringify(manifest));
    expect(() => planDesktopAssets(root, sdk)).toThrow(/清单/);
    write(rel, raw);

    const source = path.join(root, 'plugins/provider-colab/src');
    const existing = path.join(root, 'fixture-source');
    fs.renameSync(source, existing);
    fs.symlinkSync(existing, source, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => planDesktopAssets(root, sdk)).toThrow(/符号链接/);
  });

  it('uses a real current build and rejects a drifted input, manifest or output identity', async () => {
    fixture();
    const manifestFile = 'plugins/dataset-studio/stelaxis.plugin.json';
    const manifest = JSON.parse(fs.readFileSync(path.join(root, manifestFile), 'utf8'));
    manifest.version = '2.1.7-beta.1';
    write(manifestFile, JSON.stringify(manifest));
    const { pluginEntries } = planDesktopAssets(root, sdk);
    const entry = pluginEntries.find(({ file }) => file === 'plugins/dataset-studio/dist/client.mjs')!;
    const stage = path.join(root, 'candidate');
    write('candidate/' + entry.manifestFile, JSON.stringify(manifest));
    const output = path.join(stage, entry.file);
    const { metafile } = await buildPluginEntry({
      role: entry.role,
      source: path.join(root, entry.source),
      output,
      manifest,
    }, { projectRoot: root, sourcemap: false });
    expect(fs.readFileSync(output, 'utf8')).toContain('currentEntry');
    expect(fs.readFileSync(output, 'utf8')).not.toContain('staleEntry');
    expect(fs.existsSync(output + '.map')).toBe(false);
    await expect(verifyDesktopPluginEntry(root, stage, entry, metafile)).resolves.toEqual({
      id: 'stelaxis.dataset-studio',
      version: '2.1.7-beta.1',
      role: 'client',
      source: 'plugins/dataset-studio/src/client.tsx',
      file: entry.file,
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    await expect(verifyDesktopPluginEntry(root, stage, { ...entry, source: 'plugins/dataset-studio/src/server.ts' }, metafile))
      .rejects.toThrow(/实际构建路径/);

    write('candidate/' + entry.manifestFile, JSON.stringify({ ...manifest, version: '2.1.8' }));
    await expect(verifyDesktopPluginEntry(root, stage, entry, metafile)).rejects.toThrow(/已暂存清单/);
    write('candidate/' + entry.manifestFile, JSON.stringify(manifest));

    const original = fs.readFileSync(output, 'utf8');
    for (const [from, to] of [['Client', 'Server'], ['stelaxis.dataset-studio', 'stelaxis.other'], ['2.1.7-beta.1', '2.1.7']]) {
      write('candidate/' + entry.file, original.replace(from, to));
      await expect(verifyDesktopPluginEntry(root, stage, entry, metafile)).rejects.toThrow(/ID、入口角色或版本/);
    }
  });

  it('requires the declared shared runtime dependency and rejects an unregistered import', async () => {
    const source = 'src/server.ts';
    const file = 'plugins/sample/dist/server.mjs';
    const shared = 'modules/zod.mjs';
    const stage = path.join(root, 'candidate');
    const options = { source, shared, allowNode: true };
    write(source, 'import { z } from "test-shared"; export default z;');
    write('candidate/' + shared, 'export const z = {};');

    const buildWith = async (specifier: string) => {
      const { metafile } = await buildPluginEntry({
        role: 'server',
        source: path.join(root, source),
        output: path.join(stage, file),
        manifest: { id: 'sample.fixture', version: '1.0.0' },
      }, {
        projectRoot: root,
        sourcemap: false,
        serverPlugins: [{
          name: 'test-private-runtime-link',
          setup(build: import('esbuild').PluginBuild) {
            build.onResolve({ filter: /^test-shared$/ }, () => ({ path: specifier, external: true }));
          },
        }],
      });
      return metafile;
    };

    const staged = await buildWith('../../../modules/zod.mjs');
    expect(verifyDesktopBundle(root, stage, file, staged, options).usesSharedModule).toBe(true);

    fs.unlinkSync(path.join(stage, shared));
    expect(() => verifyDesktopBundle(root, stage, file, staged, options)).toThrow(/缺少/);
    write('candidate/' + shared, 'export const z = {};');

    const undeclared = await buildWith('../../../modules/other.mjs');
    expect(() => verifyDesktopBundle(root, stage, file, undeclared, options)).toThrow(/未登记/);
  });

  it('ships only the named training data modules and refuses substituted codecs', () => {
    fixture();
    const stage = path.join(root,'candidate');
    const safe = trainingRoot+'/data/cache.py';
    write('candidate/'+safe,'# cache implementation');
    expect(inspectStage(stage,new Set([safe]),[])).toEqual([safe]);
    const leaked = trainingRoot+'/data/example.py';
    write('candidate/'+leaked,'private');
    expect(()=>inspectStage(stage,new Set([safe,leaked]),[])).toThrow(/不允许/);
    write('plugins/dataset-studio/node_modules/@jsquash/webp/codec/dec/webp_dec.wasm','wrong bytes');
    expect(()=>planDesktopAssets(root,sdk)).toThrow(/指纹/);
  });

  it('rejects a node executable or license outside the pinned distribution', async () => {
    write('node.exe', 'test executable bytes\n');
    write('LICENSE', 'wrong license\n');
    await expect(validateNodeRelease(root)).rejects.toThrow(/锁定分发不匹配/);
  });

  it('keeps the existing runtime after a staging failure and refuses unrelated directories', async () => {
    const runtime = path.join(root, 'runtime');
    fs.mkdirSync(runtime);
    write('runtime/package.json', '{"name":"unrelated"}');
    expect(() => checkedOutput(runtime)).toThrow(/禁止覆盖/);
    write('runtime/package.json', '{"name":"stelaxis-runtime"}');
    write('runtime/old.bin', 'previous complete stage');
    const safe = checkedOutput(runtime);
    await expect(atomicRuntime(safe, (next: string) => {
      stagePackageMarker(next, '3.0.0');
      throw new Error('fixture build failed');
    })).rejects.toThrow('fixture build failed');
    expect(fs.readFileSync(path.join(runtime, 'old.bin'), 'utf8')).toBe('previous complete stage');
    expect(fs.readdirSync(root)).toEqual(['runtime']);

    await atomicRuntime(safe, (next: string) => {
      stagePackageMarker(next, '3.0.0');
      return inspectStage(next, new Set(['package.json']), []);
    });
    expect(fs.readdirSync(runtime)).toEqual(['package.json']);
    expect(JSON.parse(fs.readFileSync(path.join(runtime, 'package.json'), 'utf8')).version).toBe('3.0.0');
    expect(fs.readdirSync(root)).toEqual(['runtime']);
  });

  it('drops external map references and rejects token literals or private paths in the stage', () => {
    const stage = path.join(root, 'next');
    fs.mkdirSync(stage);
    write('input.mjs', 'export const value = 1;\n//# sourceMappingURL=input.mjs.map\n');
    writeRuntimeFile(stage, 'entry.mjs', path.join(root, 'input.mjs'));
    const plan = new Set(['entry.mjs']);
    expect(inspectStage(stage, plan, [])).toEqual(['entry.mjs']);
    expect(fs.readFileSync(path.join(stage, 'entry.mjs'), 'utf8')).toBe('export const value = 1;\n');
    write('next/entry.mjs', 'export const invalid = "ya29.local_demo_credential_only";');
    expect(() => inspectStage(stage, plan, [])).toThrow(/秘密/);
    write('next/entry.mjs', 'export const invalid = "Q:/Users/FixtureOnly/private/";');
    expect(() => inspectStage(stage, plan, [])).toThrow(/本机路径/);
  });
});
