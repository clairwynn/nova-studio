import fs from 'node:fs';
import files from 'node:fs/promises';
import path from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import AdmZip from 'adm-zip';
import type { PluginManifest } from '@stelaxis/plugin-sdk';
import { validatePluginDir, validatePluginDirAsync } from './pluginValidation.js';
export { validatePluginDir } from './pluginValidation.js';
import { extractPluginArchive } from './pluginArchive.js';
import { assertExternalRelease } from './pluginRelease.js';

const MAX_ZIP_ENTRIES = 2000;
const MAX_ZIP_UNCOMPRESSED_BYTES = 100 * 1024 * 1024; // 100 MiB safety ceiling
const ZIP_SYMLINK_MODE = 0o120000;

function assertExternalPluginIdAllowed(manifestId: string, builtinIds?: ReadonlySet<string>): void {
  if (builtinIds?.has(manifestId)) {
    throw new Error(`插件 ID「${manifestId}」与内置官方插件冲突，禁止覆盖安装`);
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/.test(manifestId)) {
    throw new Error('外部插件标识必须采用 vendor.name 格式');
  }
  if (manifestId.startsWith('stelaxis.')) {
    throw new Error(`外部插件 ID「${manifestId}」禁止使用官方保留前缀「stelaxis.」`);
  }
}

function assertNoSymlinks(rootDir: string, currentDir = rootDir, depth = 0): void {
  if (depth > 20) throw new Error('插件目录层级过深（超过 20 层）');
  for (const ent of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, ent.name);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new Error(`安全拒绝：插件目录不允许包含符号链接（${path.relative(rootDir, full)}）`);
    }
    if (st.isDirectory()) {
      assertNoSymlinks(rootDir, full, depth + 1);
    }
  }
}

export interface StagedUserPlugin {
  manifest: PluginManifest;
  stagedDir: string;
  installDir: string;
  dispose(): void | Promise<void>;
}

function makeStaging(root: string, prefix: string): string {
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(fs.realpathSync(root), prefix));
}

export function stagePluginFromFolder(
  sourceDir: string, userPluginsRoot: string, builtinIds?: ReadonlySet<string>,
): StagedUserPlugin {
  const resolvedSrc = path.resolve(sourceDir);
  if (!fs.existsSync(resolvedSrc) || !fs.lstatSync(resolvedSrc).isDirectory()) {
    throw new Error('找不到有效的本地插件目录');
  }
  assertNoSymlinks(resolvedSrc);
  const manifest = validatePluginDir(resolvedSrc);
  assertExternalPluginIdAllowed(manifest.id, builtinIds);
  assertExternalRelease(manifest.version);
  const stagingDir = makeStaging(userPluginsRoot, '.folder-stage-');
  try {
    fs.cpSync(resolvedSrc, stagingDir, { recursive: true, verbatimSymlinks: true });
    assertNoSymlinks(stagingDir);
    const stagedManifest = validatePluginDir(stagingDir);
    if (JSON.stringify(stagedManifest) !== JSON.stringify(manifest)) throw new Error('插件文件夹在暂存时发生变更');
    return buildStagedPlugin(stagingDir, stagingDir, stagedManifest);
  } catch (err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}

function buildStagedPlugin(stagingDir: string, stagedDir: string, manifest: PluginManifest): StagedUserPlugin {
  return {
    manifest,
    stagedDir,
    installDir: path.join(path.dirname(stagingDir), manifest.id),
    dispose: () => fs.rmSync(stagingDir, { recursive: true, force: true }),
  };
}

const reservedDeviceName = /^(?:con|conin\$|conout\$|clock\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const forbiddenSegment = /[:*?"<>|\x00-\x1f]|[ .]$/;

function archiveSegments(name: string): string[] {
  const normal = name.replace(/\\/g, '/');
  if (normal.startsWith('/') || /^[a-z]:/i.test(normal)) throw new Error('检测到非法压缩包绝对路径');
  const segments = normal.split('/').filter((part) => part && part !== '.');
  if (segments.includes('..')) throw new Error('检测到路径穿越攻击条目');
  if (segments.length > 20 || segments.some((part) => forbiddenSegment.test(part) || reservedDeviceName.test(part))) {
    throw new Error('压缩包内含非法路径名称');
  }
  return segments;
}

interface ArchivePath { name: string; directory: boolean; explicit: boolean; }

function registerArchivePath(paths: Map<string, ArchivePath>, segments: string[], directory: boolean): void {
  for (let i = 1; i <= segments.length; i++) {
    const name = segments.slice(0, i).join('/');
    const key = name.toLowerCase();
    const explicit = i === segments.length;
    const isDirectory = explicit ? directory : true;
    const previous = paths.get(key);
    if (previous && (previous.name !== name || previous.directory !== isDirectory || (explicit && previous.explicit))) {
      throw new Error('压缩包内含重复或冲突的路径');
    }
    paths.set(key, { name, directory: isDirectory, explicit: explicit || Boolean(previous?.explicit) });
  }
}

function readZipFile(entry: AdmZip.IZipEntry): Buffer {
  const limit = entry.header.size;
  const compressed = entry.getCompressedData();
  const data = entry.header.method === 0 ? compressed : entry.header.method === 8
    ? inflateRawSync(compressed, { maxOutputLength: Math.max(1, limit) })
    : null;
  if (!data || data.length !== limit || crc32(data) !== (entry.header.crc >>> 0)) {
    throw new Error('压缩包条目大小、压缩方式或校验值无效');
  }
  return data;
}

export function stagePluginFromZip(
  zipBuffer: Buffer, userPluginsRoot: string, builtinIds?: ReadonlySet<string>,
): StagedUserPlugin {
  const stagingDir = makeStaging(userPluginsRoot, '.zip-stage-');
  try {
    const entries = new AdmZip(zipBuffer).getEntries();
    if (entries.length === 0) throw new Error('插件压缩包为空');
    if (entries.length > MAX_ZIP_ENTRIES) throw new Error(`插件压缩包文件数超出安全上限（${MAX_ZIP_ENTRIES}）`);

    const paths = new Map<string, ArchivePath>();
    let totalBytes = 0;
    for (const entry of entries) {
      if ((entry.header.flags & 1) !== 0) throw new Error('不支持带密码的插件压缩包');
      const attr = entry.header.attr;
      const unixMode = (attr >>> 16) & 0o170000;
      if (unixMode === ZIP_SYMLINK_MODE || (attr & 0x0400) !== 0) throw new Error('安全拒绝：插件压缩包不允许包含符号链接');
      if (unixMode !== 0 && unixMode !== 0o100000 && unixMode !== 0o040000) throw new Error('安全拒绝：插件压缩包含特殊文件');
      const segments = archiveSegments(entry.entryName);
      if (segments.length === 0) continue;
      registerArchivePath(paths, segments, entry.isDirectory);
      const target = path.join(stagingDir, ...segments);
      if (entry.isDirectory) {
        fs.mkdirSync(target, { recursive: true });
        continue;
      }
      const claimedSize = entry.header.size;
      if (!Number.isSafeInteger(claimedSize) || claimedSize < 0 || totalBytes + claimedSize > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw new Error('插件压缩包声明解压体积超过 100 MiB 安全限制');
      }
      const data = readZipFile(entry);
      totalBytes += data.length;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data, { flag: 'wx' });
    }

    let pluginRoot = stagingDir;
    if (!fs.existsSync(path.join(stagingDir, 'stelaxis.plugin.json'))) {
      const children = fs.readdirSync(stagingDir, { withFileTypes: true });
      if (children.length === 1 && children[0]!.isDirectory()) pluginRoot = path.join(stagingDir, children[0]!.name);
    }
    assertNoSymlinks(pluginRoot);
    const manifest = validatePluginDir(pluginRoot);
    assertExternalPluginIdAllowed(manifest.id, builtinIds);
    assertExternalRelease(manifest.version);
    return buildStagedPlugin(stagingDir, pluginRoot, manifest);
  } catch (err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}

async function asyncStage(
  userPluginsRoot: string, prefix: string, fill: (directory: string) => Promise<PluginManifest | undefined>,
  builtinIds?: ReadonlySet<string>,
): Promise<StagedUserPlugin> {
  await files.mkdir(userPluginsRoot, { recursive: true });
  const directory = await files.mkdtemp(path.join(await files.realpath(userPluginsRoot), prefix));
  const dispose = () => files.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
  try {
    const previousManifest = await fill(directory);
    const children = await files.readdir(directory, { withFileTypes: true });
    const nested = !previousManifest && children.length === 1 && children[0]?.isDirectory();
    const root = nested ? path.join(directory, children[0]!.name) : directory;
    await checkFolder(root);
    const manifest = await validatePluginDirAsync(root);
    if (previousManifest && JSON.stringify(manifest) !== JSON.stringify(previousManifest)) {
      throw new Error('插件文件夹在暂存时发生变更');
    }
    assertExternalPluginIdAllowed(manifest.id, builtinIds);
    assertExternalRelease(manifest.version);
    return { ...buildStagedPlugin(directory, root, manifest), dispose };
  } catch (error) {
    await dispose().catch(() => undefined);
    throw error;
  }
}

async function checkFolder(current: string, depth = 0): Promise<void> {
  if (depth > 20) throw new Error('插件目录层级过深（超过 20 层）');
  for (const child of await files.readdir(current, { withFileTypes: true })) {
    const full = path.join(current, child.name);
    const stat = await files.lstat(full);
    if (stat.isDirectory()) await checkFolder(full, depth + 1);
    else if (!stat.isFile()) throw new Error('安全拒绝：插件目录不允许包含符号链接或特殊文件');
  }
}

export async function stagePluginFolderAsync(source: string, root: string, builtinIds: ReadonlySet<string>) {
  const absolute = path.resolve(source);
  if (!(await files.lstat(absolute).catch(() => undefined))?.isDirectory()) throw new Error('找不到有效的本地插件目录');
  await checkFolder(absolute);
  const before = await validatePluginDirAsync(absolute);
  assertExternalPluginIdAllowed(before.id, builtinIds);
  assertExternalRelease(before.version);
  return asyncStage(root, '.folder-stage-', async (directory) => {
    await files.cp(absolute, directory, { recursive: true, verbatimSymlinks: true });
    return before;
  }, builtinIds);
}

export function stagePluginZipFile(filename: string, root: string, builtinIds: ReadonlySet<string>) {
  return asyncStage(root, '.zip-stage-', async (directory) => {
    const paths = new Map<string, ArchivePath>();
    await extractPluginArchive(filename, (name, isDirectory) => {
      const segments = archiveSegments(name);
      if (!segments.length) return;
      registerArchivePath(paths, segments, isDirectory);
      return path.join(directory, ...segments);
    });
    return undefined;
  }, builtinIds);
}

function finishFreshInstallation(staged: StagedUserPlugin): { manifest: PluginManifest; installDir: string } {
  try {
    if (fs.existsSync(staged.installDir)) throw new Error('插件已安装，请使用插件管理器升级');
    fs.renameSync(staged.stagedDir, staged.installDir);
    return { manifest: staged.manifest, installDir: staged.installDir };
  } finally {
    staged.dispose();
  }
}

export function installPluginFromFolder(
  sourceDir: string, userPluginsRoot: string, builtinIds?: ReadonlySet<string>,
): { manifest: PluginManifest; installDir: string } {
  return finishFreshInstallation(stagePluginFromFolder(sourceDir, userPluginsRoot, builtinIds));
}

export function installPluginFromZipBuffer(
  zipBuffer: Buffer, userPluginsRoot: string, builtinIds?: ReadonlySet<string>,
): { manifest: PluginManifest; installDir: string } {
  return finishFreshInstallation(stagePluginFromZip(zipBuffer, userPluginsRoot, builtinIds));
}
