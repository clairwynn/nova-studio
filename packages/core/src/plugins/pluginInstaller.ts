import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { PluginManifestSchema, type PluginManifest } from '@nova/plugin-sdk';

const MAX_ZIP_ENTRIES = 2000;
const MAX_ZIP_UNCOMPRESSED_BYTES = 100 * 1024 * 1024; // 100 MiB safety ceiling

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
  return parsed.data;
}

export function installPluginFromFolder(
  sourceDir: string,
  userPluginsRoot: string,
): { manifest: PluginManifest; installDir: string } {
  const resolvedSrc = path.resolve(sourceDir);
  if (!fs.existsSync(resolvedSrc) || !fs.statSync(resolvedSrc).isDirectory()) {
    throw new Error(`找不到插件目录：${resolvedSrc}`);
  }
  const manifest = validatePluginDir(resolvedSrc);
  fs.mkdirSync(userPluginsRoot, { recursive: true });
  const installDir = path.join(userPluginsRoot, manifest.id);

  if (path.resolve(installDir).toLowerCase() === resolvedSrc.toLowerCase()) {
    return { manifest, installDir };
  }

  const tmpDir = path.join(userPluginsRoot, `.tmp-${manifest.id}-${Date.now()}`);
  try {
    fs.cpSync(resolvedSrc, tmpDir, { recursive: true });
    if (fs.existsSync(installDir)) {
      fs.rmSync(installDir, { recursive: true, force: true });
    }
    fs.renameSync(tmpDir, installDir);
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
  return { manifest, installDir };
}

export function installPluginFromZipBuffer(
  zipBuffer: Buffer,
  userPluginsRoot: string,
): { manifest: PluginManifest; installDir: string } {
  fs.mkdirSync(userPluginsRoot, { recursive: true });
  const stagingDir = path.join(userPluginsRoot, `.zip-stage-${Date.now()}`);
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
    const installDir = path.join(userPluginsRoot, manifest.id);
    if (fs.existsSync(installDir)) {
      fs.rmSync(installDir, { recursive: true, force: true });
    }
    fs.cpSync(pluginRoot, installDir, { recursive: true });
    return { manifest, installDir };
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
