import fs from 'node:fs';
import files from 'node:fs/promises';
import path from 'node:path';
import { PluginManifestSchema, type PluginManifest } from '@stelaxis/plugin-sdk';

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
  const manifestPath = path.join(dirPath, 'stelaxis.plugin.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error('目标目录缺少 stelaxis.plugin.json 清单文件');
  }
  const manifest = parseManifest(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.entry.server) assertEntryFileExists(dirPath, manifest.entry.server, '后端');
  if (manifest.entry.client) assertEntryFileExists(dirPath, manifest.entry.client, '前端');
  return manifest;
}

function parseManifest(content: string): PluginManifest {
  const parsed = PluginManifestSchema.safeParse(JSON.parse(content) as unknown);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(`插件清单校验失败：${first?.path.join('.') || 'manifest'} ${first?.message || ''}`);
  }
  return parsed.data;
}

export async function validatePluginDirAsync(dirPath: string): Promise<PluginManifest> {
  const manifest = await files.open(path.join(dirPath, 'stelaxis.plugin.json'), 'r').catch(() => {
    throw new Error('目标目录缺少 stelaxis.plugin.json 清单文件');
  });
  let parsed: PluginManifest;
  try {
    const { size } = await manifest.stat();
    if (size > 1024 * 1024) throw new Error('插件清单超过 1 MiB');
    parsed = parseManifest(await manifest.readFile('utf8'));
  } finally { await manifest.close(); }
  const realRoot = await files.realpath(dirPath);
  for (const [entry, label] of [[parsed.entry.server, '后端'], [parsed.entry.client, '前端']] as const) {
    if (!entry) continue;
    const target = await files.realpath(path.resolve(dirPath, entry)).catch(() => {
      throw new Error(`插件缺少声明的${label}入口文件：${entry}`);
    });
    if (!target.toLowerCase().startsWith((realRoot + path.sep).toLowerCase()) || !(await files.stat(target)).isFile()) {
      throw new Error(`插件${label}入口越界或不是有效文件：${entry}`);
    }
  }
  return parsed;
}
