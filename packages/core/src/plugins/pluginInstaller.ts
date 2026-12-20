import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { PluginManifestSchema, type PluginManifest } from '@nova/plugin-sdk';

const MAX_ZIP_ENTRIES = 2000;
const MAX_ZIP_UNCOMPRESSED_BYTES = 100 * 1024 * 1024; // 100 MiB safety ceiling
const ZIP_SYMLINK_MODE = 0o120000;

function assertEntryFileExists(dirPath: string, relativeEntry: string, label: string): void {
  const candidate = path.resolve(dirPath, relativeEntry);
  if (!fs.existsSync(candidate)) {
    throw new Error(`插件缺少声明的${label}入口文件：${relativeEntry}`);
  }
  const realRoot = fs.realpathSync(dirPath);
  const realTarget = fs.realpathSync(candidate);
  const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  if (!realTarget.toLowerCase().startsWith(prefix.toLowerCase()) || !fs.statSync(realTarget).isFile()) {
    throw new Error(`插件${label}入口越界或不是有效文件：${relativeEntry}`);
  }
}

export function validatePluginDir(dirPath: string): PluginManifest {
  const manifestPath = path.join(dirPath, 'nova.plugin.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error('目标目录缺少 nova.plugin.json 清单文件');
  }
  const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown;
  const parsed = PluginManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(`插件清单校验失败：${first?.path.join('.') || 'manifest'} ${first?.message || ''}`);
  }
  if (parsed.data.entry.server) {
    assertEntryFileExists(dirPath, parsed.data.entry.server, '后端');
  }
  if (parsed.data.entry.client) {
    assertEntryFileExists(dirPath, parsed.data.entry.client, '前端');
  }
  return parsed.data;
}

function assertExternalPluginIdAllowed(manifestId: string, builtinIds?: ReadonlySet<string>): void {
  if (builtinIds?.has(manifestId)) {
    throw new Error(`插件 ID「${manifestId}」与内置官方插件冲突，禁止覆盖安装`);
  }
  if (manifestId.startsWith('nova.')) {
    throw new Error(`外部插件 ID「${manifestId}」禁止使用官方保留前缀「nova.」`);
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

function swapDirAtomically(srcDir: string, installDir: string): void {
  const backupDir = `${installDir}.bak-${crypto.randomUUID()}`;
  const hadExisting = fs.existsSync(installDir);
  if (hadExisting) {
    fs.renameSync(installDir, backupDir);
  }
  try {
    fs.renameSync(srcDir, installDir);
  } catch (err) {
    // Fallback copy if cross-device, else rollback existing plugin
    try {
      fs.cpSync(srcDir, installDir, { recursive: true });
    } catch {
      if (hadExisting && fs.existsSync(backupDir)) {
        fs.rmSync(installDir, { recursive: true, force: true });
        fs.renameSync(backupDir, installDir);
      }
      throw err;
    }
  }
  if (hadExisting && fs.existsSync(backupDir)) {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
}

export function installPluginFromFolder(
  sourceDir: string,
  userPluginsRoot: string,
  builtinIds?: ReadonlySet<string>,
): { manifest: PluginManifest; installDir: string } {
  const resolvedSrc = path.resolve(sourceDir);
  if (!fs.existsSync(resolvedSrc) || !fs.statSync(resolvedSrc).isDirectory()) {
    throw new Error(`找不到插件目录：${resolvedSrc}`);
  }
  assertNoSymlinks(resolvedSrc);
  const manifest = validatePluginDir(resolvedSrc);
  assertExternalPluginIdAllowed(manifest.id, builtinIds);

  fs.mkdirSync(userPluginsRoot, { recursive: true });
  const installDir = path.join(userPluginsRoot, manifest.id);

  if (path.resolve(installDir).toLowerCase() === resolvedSrc.toLowerCase()) {
    return { manifest, installDir };
  }

  const tmpDir = path.join(userPluginsRoot, `.tmp-${manifest.id}-${crypto.randomUUID()}`);
  try {
    fs.cpSync(resolvedSrc, tmpDir, { recursive: true });
    swapDirAtomically(tmpDir, installDir);
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
  return { manifest, installDir };
}

export function installPluginFromZipBuffer(
  zipBuffer: Buffer,
  userPluginsRoot: string,
  builtinIds?: ReadonlySet<string>,
): { manifest: PluginManifest; installDir: string } {
  fs.mkdirSync(userPluginsRoot, { recursive: true });
  const stagingDir = path.join(userPluginsRoot, `.zip-stage-${crypto.randomUUID()}`);
  fs.mkdirSync(stagingDir, { recursive: true });

  try {
    const zip = new AdmZip(zipBuffer);
    const entries = zip.getEntries();
    if (entries.length === 0) {
      throw new Error('插件压缩包为空');
    }
    if (entries.length > MAX_ZIP_ENTRIES) {
      throw new Error(`插件压缩包文件数超出安全上限（${MAX_ZIP_ENTRIES}）`);
    }

    let declaredTotalBytes = 0;
    for (const entry of entries) {
      // Reject UNIX symlink entries encoded in external attributes
      const unixMode = (entry.header.attr >>> 16) & 0o170000;
      if (unixMode === ZIP_SYMLINK_MODE) {
        throw new Error(`安全拒绝：插件压缩包不允许包含符号链接（${entry.entryName}）`);
      }
      if (!entry.isDirectory) {
        const declared = Math.max(0, Number(entry.header.size) || 0);
        declaredTotalBytes += declared;
        if (declared > MAX_ZIP_UNCOMPRESSED_BYTES || declaredTotalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
          throw new Error('插件压缩包声明解压体积超过 100 MiB 安全限制');
        }
      }
    }

    let totalBytes = 0;
    for (const entry of entries) {
      const normalized = entry.entryName.replace(/\\/g, '/');
      if (normalized.includes('\0') || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
        throw new Error(`检测到非法压缩包路径：${entry.entryName}`);
      }
      const segments = normalized.split('/').filter((s) => s && s !== '.');
      if (segments.includes('..')) {
        throw new Error(`检测到路径穿越攻击条目：${entry.entryName}`);
      }
      if (segments.length === 0) continue;

      const targetPath = path.resolve(stagingDir, ...segments);
      if (!targetPath.toLowerCase().startsWith(path.resolve(stagingDir).toLowerCase() + path.sep)) {
        throw new Error(`压缩包条目越出解压目录：${entry.entryName}`);
      }

      if (entry.isDirectory) {
        fs.mkdirSync(targetPath, { recursive: true });
      } else {
        const data = entry.getData();
        totalBytes += data.length;
        if (totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
          throw new Error('插件压缩包解压后体积超过 100 MiB 安全限制');
        }
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, data);
      }
    }

    // Support either root-level nova.plugin.json or single top-level folder wrapping it
    let pluginRoot = stagingDir;
    if (!fs.existsSync(path.join(stagingDir, 'nova.plugin.json'))) {
      const children = fs.readdirSync(stagingDir, { withFileTypes: true }).filter((d) => d.isDirectory());
      if (children.length === 1 && fs.existsSync(path.join(stagingDir, children[0]!.name, 'nova.plugin.json'))) {
        pluginRoot = path.join(stagingDir, children[0]!.name);
      }
    }

    const manifest = validatePluginDir(pluginRoot);
    assertExternalPluginIdAllowed(manifest.id, builtinIds);
    const installDir = path.join(userPluginsRoot, manifest.id);
    swapDirAtomically(pluginRoot, installDir);
    return { manifest, installDir };
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
