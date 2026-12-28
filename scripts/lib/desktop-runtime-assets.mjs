import crypto from 'node:crypto';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';

import { pluginResources } from './desktop-plugin-resources.mjs';

const PLUGINS = Object.freeze({
  'dataset-collector': true,
  'dataset-tagger': true,
  'training-engine': true,
  'dataset-studio': true,
  'engine-custom-script': false,
  'engine-headless-lora': false,
  'provider-colab': true,
  'storage-cloud': true,
  'trainer-studio': true,
  'workflow-automation': true,
  'workload-comfyui': true,
});
export const officialPluginCount = Object.keys(PLUGINS).length;
const PYTHON = Object.freeze([
  'stelaxis_account_helper.py', 'stelaxis_bound_alloc.py', 'stelaxis_drive_mount.py',
  'stelaxis_proxy_guard.py', 'stelaxis_watchdog.py', 'stelaxis_wsl_proxy_bridge.py', 'patch_colab_cli.py',
]);
const PROFILES = Object.freeze([
  'anima.json', 'dit_generic.json', 'flux1_dev.json', 'moss_image.json', 'sdxl_illustrious.json',
]);

export const NODE_RELEASE = Object.freeze({
  version: '24.21.0',
  arch: 'x64',
  platform: 'win32',
  sha256: 'ba4e6d110e8c1592a1ecd390f6b05f3da124b13871a5be62b341a07a853c6c32',
  licenseSha256: 'ed34dd8e3f0a78dbaf00d0444ce8e285b015b765379c2e17880455f70370f8e9',
});

const WEB_ROOT = 'apps/web/dist';
const WEB_ASSET_PATTERN = /^(?:[a-z0-9_.-]+-)[a-z0-9_-]{8,}\.(?:m?js|css|wasm|svg|png|jpe?g|webp|avif|gif|ico|woff2?|ttf|otf)$/i;
const DEBUG_ASSET_PATTERN = /(?:^|[._-])(?:debug|trace|test|spec|fixture|mock|devtools)(?:[._-]|$)/i;
const WEB_REFERENCE = /["'\x60(](?:(?:\.\/|\/)?assets\/|\.\/)([a-zA-Z0-9_.-]+\.[a-zA-Z0-9]+)(?=["'\x60)?#])/g;
const PLAIN_REFERENCED_CHUNK = /["'\x60]([a-zA-Z0-9_.-]+-[a-zA-Z0-9_-]{8,}\.m?js)["'\x60]/g;

function pathSegments(rel) {
  if (rel.includes('\\') || path.posix.isAbsolute(rel) || rel.includes(':')
      || rel.split('/').some((component) => !component || component === '.' || component === '..')) {
    throw new Error('运行时文件路径越界');
  }
  return rel.split('/');
}

export function requireAsset(root, rel, kind = 'file') {
  let resolved = root;
  const segments = pathSegments(rel);
  for (const [index, part] of segments.entries()) {
    resolved = path.join(resolved, part);
    let meta;
    try { meta = fs.lstatSync(resolved); } catch {
      throw new Error('缺少桌面运行时资源 ' + rel);
    }
    const last = index === segments.length - 1;
    if (meta.isSymbolicLink()
        || ((!last || kind === 'directory') ? !meta.isDirectory() : !meta.isFile() || meta.size === 0)) {
      throw new Error('桌面运行时资源格式无效或含符号链接 ' + rel);
    }
  }
  return resolved;
}

export function readJsonFile(file, label) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
  } catch {
    throw new Error('无效的运行时 JSON ' + label);
  }
}

export async function shaFile(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function validateNodeRelease(nodeDir) {
  const binary = requireAsset(nodeDir, 'node.exe');
  const license = requireAsset(nodeDir, 'LICENSE');
  const [actual, actualLicense] = await Promise.all([shaFile(binary), shaFile(license)]);
  if (actual !== NODE_RELEASE.sha256 || actualLicense !== NODE_RELEASE.licenseSha256) {
    throw new Error('Node 24.21.0 Windows x64 或随附 LICENSE 与本机锁定分发不匹配');
  }
  return new Map([['node.exe', binary], ['NODE-LICENSE.txt', license]]);
}

function addAssets(projectRoot, assets, keys) {
  for (const key of keys) assets.set(key, requireAsset(projectRoot, key));
}

function webAssets(projectRoot, assets) {
  addAssets(projectRoot, assets, [WEB_ROOT + '/index.html', WEB_ROOT + '/first-paint.js', WEB_ROOT + '/stelaxis.svg']);
  const directory = requireAsset(projectRoot, WEB_ROOT + '/assets', 'directory');
  const names = new Set();
  for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!WEB_ASSET_PATTERN.test(dirent.name) || DEBUG_ASSET_PATTERN.test(dirent.name)) continue;
    names.add(dirent.name);
    addAssets(projectRoot, assets, [WEB_ROOT + '/assets/' + dirent.name]);
  }
  const html = fs.readFileSync(assets.get(WEB_ROOT + '/index.html'), 'utf8');
  const roots = [...html.matchAll(/(?:src|href)\s*=\s*["'](?:\.\/|\/)?assets\/([^"'#?]+)["']/gi)].map((match) => match[1]);
  if (!roots.some((name) => /\.m?js$/i.test(name))) throw new Error('网页入口缺少构建产物引用');
  for (const name of roots) {
    if (!names.has(name)) throw new Error('网页入口引用了缺失资产 ' + name);
  }
  for (const name of names) {
    if (!/\.(?:m?js|css)$/i.test(name)) continue;
    const text = fs.readFileSync(assets.get(WEB_ROOT + '/assets/' + name), 'utf8');
    const candidates = [
      ...[...text.matchAll(WEB_REFERENCE)].map((match) => match[1]),
      ...[...text.matchAll(PLAIN_REFERENCED_CHUNK)].map((match) => match[1]),
    ];
    if (candidates.some((target) => WEB_ASSET_PATTERN.test(target) && !names.has(target))) {
      throw new Error('网页构建引用了缺失的资源 ' + name);
    }
  }
}

function pluginAssets(projectRoot, assets, manifestSchema) {
  const root = requireAsset(projectRoot, 'plugins', 'directory');
  for (const item of fs.readdirSync(root, { withFileTypes: true })) {
    if (item.name.startsWith('.')) continue;
    const folder = path.join(root, item.name);
    if (item.isSymbolicLink() || (item.isDirectory() && fs.existsSync(path.join(folder, 'stelaxis.plugin.json'))
      && !Object.hasOwn(PLUGINS, item.name))) {
      throw new Error('存在未登记的官方插件发布目录');
    }
  }
  const entries = [];
  for (const [id, client] of Object.entries(PLUGINS)) {
    const root = 'plugins/' + id;
    const key = root + '/stelaxis.plugin.json';
    addAssets(projectRoot, assets, [key]);
    const parsed = manifestSchema.safeParse(readJsonFile(assets.get(key), key));
    if (!parsed.success) throw new Error('官方插件清单校验失败 ' + id);
    const { id: manifestId, version, entry } = parsed.data;
    if (parsed.data.apiVersion !== '3' || manifestId !== 'stelaxis.' + id || !/^[0-9A-Za-z.+-]+$/.test(version)
        || entry.server?.replace(/^\.\//, '') !== 'dist/server.mjs'
        || (client ? entry.client?.replace(/^\.\//, '') !== 'dist/client.mjs' : Boolean(entry.client))) {
      throw new Error('官方插件的身份、版本或入口与发布清单不符 ' + id);
    }
    const sourceDir = requireAsset(projectRoot, root + '/src', 'directory');
    const clientModule = client && fs.readdirSync(sourceDir).includes('client.tsx') ? 'client.tsx' : 'client.ts';
    for (const [role, moduleName] of client ? [['server', 'server.ts'], ['client', clientModule]] : [['server', 'server.ts']]) {
      const source = root + '/src/' + moduleName;
      requireAsset(projectRoot, source);
      entries.push({
        id: manifestId,
        version,
        role,
        source,
        file: root + '/dist/' + role + '.mjs',
        manifestFile: key,
      });
    }
  }
  return entries;
}

export function relativeModuleSpecifier(fromFile, toFile) {
  const relative = path.relative(path.dirname(fromFile), toFile).split(path.sep).join('/');
  return relative.startsWith('.') ? relative : './' + relative;
}

export function verifyDesktopBundle(projectRoot, stage, file, metafile, { source, shared, allowNode = false } = {}) {
  const outputs = Object.entries(metafile.outputs);
  const [builtPath, builtInfo] = outputs[0] ?? [];
  const product = requireAsset(stage, file);
  if (outputs.length !== 1 || path.resolve(projectRoot, builtPath) !== product
      || (source && (!builtInfo.entryPoint || path.resolve(projectRoot, builtInfo.entryPoint) !== path.join(projectRoot, source)))) {
    throw new Error('桌面运行时入口的实际构建路径不符 ' + file);
  }

  const sharedSpecifier = shared ? relativeModuleSpecifier(product, requireAsset(stage, shared)) : null;
  let usesSharedModule = false;
  for (const imported of builtInfo.imports) {
    if (imported.external && allowNode && isBuiltin(imported.path)) continue;
    if (imported.external && imported.path === sharedSpecifier && imported.kind === 'import-statement') {
      usesSharedModule = true;
      continue;
    }
    throw new Error('桌面入口含未登记的外部引用 ' + file);
  }

  return { product, exports: builtInfo.exports, usesSharedModule };
}

export async function verifyDesktopPluginEntry(projectRoot, stage, planned, metafile, shared) {
  const { id, version, role, source, file, manifestFile } = planned;
  const server = role === 'server';
  const verified = verifyDesktopBundle(projectRoot, stage, file, metafile, {
    source,
    shared: server ? shared : undefined,
    allowNode: server,
  });

  const manifest = readJsonFile(requireAsset(stage, manifestFile), manifestFile);
  if (manifest.apiVersion !== '3' || manifest.id !== id || manifest.version !== version
      || manifest.entry?.[role]?.replace(/^\.\//, '') !== 'dist/' + role + '.mjs') {
    throw new Error('官方插件入口与已暂存清单不符 ' + file);
  }
  const { product, usesSharedModule } = verified;
  const banner = fs.readFileSync(product, 'utf8').split(/\r?\n/, 1)[0];
  const label = role === 'server' ? 'Server' : 'Client';
  if (banner !== '// Stelaxis Plugin ' + label + ' Bundle: ' + id + '@' + version) {
    throw new Error('官方插件产物的 ID、入口角色或版本不符 ' + file);
  }
  return { id, version, role, source, file, sha256: await shaFile(product), ...(usesSharedModule && { sharedModules: [shared] }) };
}

function strictResourceSet(root, rel, names, extension, assets) {
  const folder = requireAsset(root, rel, 'directory');
  const inventory = fs.readdirSync(folder, { withFileTypes: true });
  if (inventory.some((entry) => entry.name.toLowerCase().endsWith(extension) && !names.includes(entry.name))) {
    throw new Error('存在未登记的发布资源 ' + rel);
  }
  addAssets(root, assets, names.map((name) => rel + '/' + name));
}

export function planDesktopAssets(projectRoot, sdk) {
  const assets = new Map();
  addAssets(projectRoot, assets, ['LICENSE', 'scripts/stelaxis-ctl.mjs', 'scripts/stelaxis-mcp.mjs', 'scripts/lib/control-target.mjs']);
  requireAsset(projectRoot, 'apps/server/dist/index.js');
  requireAsset(projectRoot, 'apps/server/src/index.ts');
  const pluginEntries = pluginAssets(projectRoot, assets, sdk.PluginManifestSchema);
  strictResourceSet(projectRoot, 'plugins/provider-colab/scripts', PYTHON, '.py', assets);
  const profileDir = 'plugins/engine-headless-lora/src/profiles';
  strictResourceSet(projectRoot, profileDir, PROFILES, '.json', assets);
  for (const name of PROFILES) {
    const key = profileDir + '/' + name;
    const result = sdk.ModelProfileSchema.safeParse(readJsonFile(assets.get(key), key));
    if (!result.success) throw new Error('无效的内置模型画像 ' + name);
  }
  pluginResources(projectRoot, assets, requireAsset);
  webAssets(projectRoot, assets);
  return { assets, pluginEntries };
}
