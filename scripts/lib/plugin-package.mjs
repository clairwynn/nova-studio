import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { crc32, inflateRawSync } from 'node:zlib';
import { PluginManifestSchema, PluginGroupSchema } from '../../packages/plugin-sdk/dist/index.js';
import { archiveName, collectRuntime, MANIFEST_FILE, MAX_FILE_BYTES, readPluginDirectory, validateManifest } from './plugin-contract-files.mjs';

const require = createRequire(new URL('../../packages/core/package.json', import.meta.url));
const AdmZip = require('adm-zip');
const MAX_ENTRIES = 2000;
const COLLECTION_INDEX = 'stelaxis.collection.json';

export function readDirectory(dir, maxExpandedBytes = MAX_FILE_BYTES) {
  return readPluginDirectory(dir, PluginManifestSchema, maxExpandedBytes);
}

function zipFiles(buffer, maxExpandedBytes = MAX_FILE_BYTES) {
  if (buffer.length > MAX_FILE_BYTES) throw new Error('插件 ZIP 大于 100 MiB');
  const entries = new AdmZip(buffer).getEntries();
  if (!entries.length || entries.length > MAX_ENTRIES) throw new Error('无效的 ZIP 条目数');
  const found = new Map();
  const nodes = new Map();
  let bytes = 0;
  for (const entry of entries) {
    const key = archiveName(entry.entryName);
    const canonical = key.toLowerCase();
    const attr = entry.header.attr >>> 0;
    if (((attr >>> 16) & 0o170000) === 0o120000 || (attr & 0x0400)) {
      throw new Error('插件 ZIP 不允许符号链接或重解析点');
    }
    if (nodes.has(canonical)) throw new Error('ZIP 路径重复或大小写冲突');
    nodes.set(canonical, { key, directory: entry.isDirectory });
    if (!entry.isDirectory) {
      const size = Number(entry.header.size);
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('无效的 ZIP 文件大小');
      bytes += size;
      if (bytes > maxExpandedBytes) throw new Error('ZIP 累计解压体积超过限制');
      found.set(key, entry);
    }
  }
  for (const { key } of nodes.values()) {
    const parts = key.split('/');
    for (let length = 1; length < parts.length; length++) {
      const parent = parts.slice(0, length).join('/');
      const old = nodes.get(parent.toLowerCase());
      if (old && (old.key !== parent || !old.directory)) throw new Error('ZIP 路径结构冲突');
      if (!old) nodes.set(parent.toLowerCase(), { key: parent, directory: true });
    }
  }

  const files = new Map();
  bytes = 0;
  for (const [key, entry] of found) {
    const { flags, method, compressedSize, size, crc } = entry.header;
    if ((flags & 1) || ![0, 8].includes(method)) throw new Error('插件 ZIP 使用不支持的压缩或加密方式');
    const compressed = entry.getCompressedData();
    if (compressed.length !== compressedSize) throw new Error('ZIP 压缩数据不完整');
    let data;
    try {
      data = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: Math.max(size, 1) });
    } catch {
      throw new Error('ZIP 解压超出声明大小或内容无效');
    }
    bytes += data.length;
    if (data.length !== size || bytes > maxExpandedBytes || crc32(data) !== (crc >>> 0)) {
      throw new Error('ZIP 解压后的大小或 CRC 不符合声明');
    }
    files.set(key, data);
  }
  for (const { key, directory } of nodes.values()) {
    if (directory && ![...files.keys()].some((file) => file.startsWith(key + '/'))) {
      throw new Error('插件 ZIP 含有非运行目录');
    }
  }
  return files;
}

function totalBytes(files) {
  return [...files.values()].reduce((total, data) => total + data.length, 0);
}

function checkZipPlugin(files, maxExpandedBytes = MAX_FILE_BYTES) {
  const manifests = [...files.keys()].filter((key) => /^([^/]+\/)?stelaxis\.plugin\.json$/.test(key));
  if (manifests.length !== 1) throw new Error('ZIP 必须包含唯一根级插件清单或单层外包目录');
  const manifestKey = manifests[0];
  const prefix = manifestKey.slice(0, -MANIFEST_FILE.length);
  if ([...files.keys()].some((key) => !key.startsWith(prefix))) throw new Error('ZIP 混入外部文件');
  const local = new Map([...files].map(([key, value]) => [key.slice(prefix.length), value]));
  const manifest = validateManifest(local.get(MANIFEST_FILE), PluginManifestSchema);
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  if (manifestBytes.length > maxExpandedBytes) throw new Error('ZIP 累计解压体积超过限制');
  const assets = collectRuntime(manifest, (key) => local.get(key), maxExpandedBytes - manifestBytes.length);
  if (assets.has('package.json')) {
    const format = local.get('package.json');
    let parsed;
    try { parsed = format && JSON.parse(format.toString('utf8')); } catch { /* invalid */ }
    if (!parsed || parsed.type !== 'module' || Object.keys(parsed).length !== 1) {
      throw new Error('ZIP 的 package.json 只能声明 ESM 格式');
    }
  }
  assets.set(MANIFEST_FILE, manifestBytes);
  if (assets.size !== local.size || [...local.keys()].some((key) => !assets.has(key))) {
    throw new Error('ZIP 含有未获准的发布文件，例如源码地图、依赖、配置或调试文件');
  }
  return { manifest, files: assets };
}

function makeZip(files) {
  if (!files.size || files.size > MAX_ENTRIES) throw new Error('无效的发布条目数');
  let bytes = 0;
  const archive = new AdmZip();
  const date = new Date(2000, 0, 1, 12);
  for (const [name, data] of [...files].sort((a, b) => a[0] < b[0] ? -1 : Number(a[0] !== b[0]))) {
    bytes += data.length;
    if (bytes > MAX_FILE_BYTES) throw new Error('发布包解压体积大于 100 MiB');
    const entry = archive.addFile(archiveName(name), data);
    entry.header.time = date;
  }
  const contents = archive.toBuffer();
  if (contents.length > MAX_FILE_BYTES) throw new Error('发布包大于 100 MiB');
  return contents;
}

function groupOf(core, pack) {
  return core.resolvePluginGroup(pack.manifest);
}

function checkCollection(core, files, maxExpandedBytes = MAX_FILE_BYTES) {
  const indexBytes = files.get(COLLECTION_INDEX);
  let index;
  try { index = JSON.parse(indexBytes.toString('utf8')); } catch { throw new Error('无效的集合索引'); }
  let remaining = maxExpandedBytes - indexBytes.length;
  if (remaining < 0) throw new Error('集合内所有子包累计解压体积超过限制');
  const group = PluginGroupSchema.parse(index?.group);
  if (Object.keys(index).length !== 3 || index.schemaVersion !== 1 || !Array.isArray(index.plugins) || !index.plugins.length
      || files.size !== index.plugins.length + 1) throw new Error('无效的集合索引');
  const used = new Set();
  const packs = index.plugins.map((item) => {
    if (!item || Object.keys(item).length !== 3 || typeof item.file !== 'string' || used.has(item.file)
        || !/^plugins\/[a-z0-9][a-z0-9.-]+\.zip$/.test(item.file) || !files.has(item.file)) {
      throw new Error('集合索引与 ZIP 文件不一致');
    }
    used.add(item.file);
    const packFiles = zipFiles(files.get(item.file), remaining);
    const pack = checkZipPlugin(packFiles, remaining);
    remaining -= Math.max(totalBytes(packFiles), totalBytes(pack.files));
    if (remaining < 0) throw new Error('集合内所有子包累计解压体积超过限制');
    if (pack.manifest.id !== item.id || pack.manifest.version !== item.version
        || item.file !== 'plugins/' + item.id + '.zip' || groupOf(core, pack) !== group) {
      throw new Error('集合索引与插件身份、版本或分组不一致');
    }
    return pack;
  });
  return packs;
}

export function inspectInput(input, core, maxExpandedBytes = MAX_FILE_BYTES) {
  const stat = fs.lstatSync(input);
  if (stat.isSymbolicLink()) throw new Error('拒绝符号链接');
  if (stat.isDirectory()) return { packs: [readDirectory(input, maxExpandedBytes)], kind: 'directory' };
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES || !input.toLowerCase().endsWith('.zip')) {
    throw new Error('输入应为真实插件目录或不超过 100 MiB 的 ZIP');
  }
  const files = zipFiles(fs.readFileSync(input));
  if (files.has(COLLECTION_INDEX)) return { packs: checkCollection(core, files, maxExpandedBytes), kind: 'collection' };
  if (totalBytes(files) > maxExpandedBytes) throw new Error('ZIP 累计解压体积超过限制');
  return { packs: [checkZipPlugin(files, maxExpandedBytes)], kind: 'zip' };
}

export function packDirectory(dir, maxExpandedBytes = MAX_FILE_BYTES) {
  const pack = readDirectory(dir, maxExpandedBytes);
  const buffer = makeZip(pack.files);
  checkZipPlugin(zipFiles(buffer));
  return { buffer, ids: [pack.manifest.id], files: [...pack.files.keys()].sort() };
}

export function packGroup(root, groupName, core, maxExpandedBytes = MAX_FILE_BYTES) {
  const group = PluginGroupSchema.parse(groupName);
  const stat = fs.lstatSync(root);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('分组打包需要真实的插件父目录');
  const files = new Map();
  const plugins = [];
  let remaining = maxExpandedBytes;
  for (const child of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (child.name.startsWith('.')) continue;
    if (child.isSymbolicLink()) throw new Error('分组目录不得包含符号链接');
    if (!child.isDirectory()) continue;
    const dir = path.join(root, child.name);
    const manifestPath = path.join(dir, MANIFEST_FILE);
    if (!fs.existsSync(manifestPath)) continue;
    const meta = fs.lstatSync(manifestPath);
    if (meta.isSymbolicLink() || !meta.isFile() || meta.size > MAX_FILE_BYTES) throw new Error('分组清单不是安全文件');
    const manifest = validateManifest(fs.readFileSync(manifestPath), PluginManifestSchema);
    if (core.resolvePluginGroup(manifest) !== group) continue;
    const pack = readDirectory(dir, remaining);
    remaining -= totalBytes(pack.files);
    const { id, version } = pack.manifest;
    const file = 'plugins/' + id + '.zip';
    if (files.has(file)) throw new Error('集合内插件 ID 重复: ' + id);
    if (pack.manifest.version !== manifest.version || pack.manifest.id !== manifest.id
        || groupOf(core, pack) !== group) throw new Error('打包期间插件清单已变化');
    files.set(file, makeZip(pack.files));
    plugins.push({ id, version, file });
  }
  if (!plugins.length) throw new Error('目标分组没有可打包的外部插件');
  const indexBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, group, plugins }, null, 2) + '\n');
  if (indexBytes.length > remaining) throw new Error('集合内所有子包累计解压体积超过限制');
  files.set(COLLECTION_INDEX, indexBytes);
  const buffer = makeZip(files);
  checkCollection(core, zipFiles(buffer), maxExpandedBytes);
  return { buffer, ids: plugins.map(({ id }) => id), files: [...files.keys()].sort() };
}
