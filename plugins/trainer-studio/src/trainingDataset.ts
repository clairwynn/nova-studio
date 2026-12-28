import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatasetProvider, PluginContext } from '@stelaxis/plugin-sdk';
import { readDatasetHealth, type DatasetHealthSummary } from './datasetHealth.js';
import type { DatasetRecordWithMeta } from './preflightDataset.js';

interface TrainingDatasetInput {
  datasetId?: string;
  datasetProviderId?: string;
  localDatasetPath?: string;
}

type TrainingDatasetResolution =
  | { dataset: DatasetRecordWithMeta; provider: DatasetProvider | null; health: DatasetHealthSummary | null }
  | { error: string };

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

async function readPrefix(file: string, bytes: number): Promise<Buffer> {
  const handle = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

function hasImageHeader(buf: Buffer, ext: string): boolean {
  if (ext === '.png') return buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIGNATURE)
    && buf.toString('ascii', 12, 16) === 'IHDR' && buf.readUInt32BE(16) > 0 && buf.readUInt32BE(20) > 0;
  if (ext === '.jpg' || ext === '.jpeg') return buf.length >= 8 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (ext === '.webp') return buf.length >= 20 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  if (ext === '.gif') return buf.length >= 13 && /^GIF8[79]a$/.test(buf.toString('ascii', 0, 6))
    && buf.readUInt16LE(6) > 0 && buf.readUInt16LE(8) > 0;
  return buf.length >= 26 && buf.toString('ascii', 0, 2) === 'BM' && buf.readInt32LE(18) > 0 && buf.readInt32LE(22) !== 0;
}

async function inspectLocalDataset(rawPath: string): Promise<TrainingDatasetResolution> {
  if (!path.isAbsolute(rawPath) || /^[\\/]{2}/.test(rawPath) || /[\u0000-\u001f\u007f]/.test(rawPath)) {
    return { error: '请选择本机绝对文件夹路径' };
  }
  const selected = path.resolve(rawPath);
  if (path.parse(selected).root === selected) return { error: '请选择具体数据文件夹，不能选择磁盘根目录' };
  try {
    const rootStat = await fs.lstat(selected);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return { error: '本机数据集必须是普通文件夹' };
    const root = await fs.realpath(selected);
    if (/^[\\/]{2}/.test(root)) return { error: '请选择本机文件夹，网络位置不能作为数据集' };
    let fileCount = 0, totalBytes = 0, totalImages = 0, corruptedCount = 0, captionedCount = 0, emptyCaptionCount = 0;
    const pending = [root];
    while (pending.length) {
      const dir = pending.pop()!;
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const byName = new Map(entries.filter((entry) => entry.isFile()).map((entry) => [entry.name.toLowerCase(), entry.name]));
      for (const entry of entries) {
        if (entry.name.startsWith('.') || (entry.isDirectory() && entry.name.startsWith('_'))) continue;
        const full = path.join(dir, entry.name);
        const stat = await fs.lstat(full);
        if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
          return { error: '本机数据文件夹包含链接或非常规文件，请先移除后再使用' };
        }
        if (stat.isDirectory()) { pending.push(full); continue; }
        fileCount++;
        totalBytes += stat.size;
        const ext = path.extname(entry.name).toLowerCase();
        if (!IMAGE_EXTENSIONS.has(ext)) continue;
        totalImages++;
        if (!hasImageHeader(await readPrefix(full, 32), ext)) { corruptedCount++; continue; }
        const caption = byName.get(path.basename(entry.name, path.extname(entry.name)).toLowerCase() + '.txt');
        if (caption) {
          const captionPath = path.join(dir, caption);
          const captionStat = await fs.lstat(captionPath);
          if (!captionStat.isFile() || captionStat.isSymbolicLink()) return { error: '本机数据文件夹包含不安全的标注文件' };
          if ((await readPrefix(captionPath, 4096)).toString('utf8').trim()) captionedCount++;
          else emptyCaptionCount++;
        }
      }
    }
    const valid = totalImages - corruptedCount;
    const missingCaptionCount = valid - captionedCount;
    const health: DatasetHealthSummary = {
      totalImages, captionedCount, missingCaptionCount, corruptedCount, emptyCaptionCount,
      captionReadErrorCount: 0, smallImageCount: 0, suggestedResolution: 1024,
      readyForTraining: valid > 0, captionCoverage: valid ? captionedCount / valid : 0,
      status: !totalImages ? 'empty' : corruptedCount ? 'error' : missingCaptionCount ? 'warning' : 'ready',
    };
    return {
      dataset: {
        id: 'local-' + crypto.createHash('sha256').update(root).digest('hex').slice(0, 20),
        name: path.basename(root), localPath: root, importMode: 'folder', fileCount,
        totalBytes, createdAt: rootStat.birthtimeMs, imageCount: valid,
      },
      provider: null, health,
    };
  } catch { return { error: '无法读取本机数据文件夹，请检查路径和访问权限' }; }
}

export async function resolveTrainingDataset(ctx: PluginContext, input: TrainingDatasetInput): Promise<TrainingDatasetResolution> {
  const id = input.datasetId?.trim() ?? '';
  const providerId = input.datasetProviderId?.trim() ?? '';
  const folder = input.localDatasetPath?.trim() ?? '';
  if (folder) return id || providerId ? { error: '只能选择一种数据来源' } : inspectLocalDataset(folder);
  if (!id) return { error: '请选择可用数据集或本机文件夹' };

  const selected = providerId ? ctx.registry.getDatasetProvider(providerId) : null;
  const providers = providerId ? selected ? [selected] : [] : ctx.registry.listDatasetProviders();
  for (const provider of providers) {
    const dataset = await provider.getDataset(id).catch(() => null);
    if (dataset) return { dataset, provider, health: await readDatasetHealth(provider, dataset.id) };
  }
  return { error: '找不到数据集：' + id };
}
