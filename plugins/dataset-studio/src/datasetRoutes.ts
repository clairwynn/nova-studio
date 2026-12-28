import fs from 'node:fs';
import path from 'node:path';
import type { DatasetRecord, PluginContext, PluginHttpResponse } from '@stelaxis/plugin-sdk';
import { invalidateDatasetHealthCache } from './analyzer.js';
import { extractTarArchiveSafely, extractZipArchiveSafely } from './archiveImport.js';
import type { CaptionUndoStore } from './captionUndo.js';
import { DatasetDeleteConflict, datasetDeleteTag, removeConfirmedDataset } from './datasetDeletion.js';
import {
  getImageMime,
  IMAGE_EXTS,
  isPathContainedReal,
  isSameOrNested,
  pathExistsOrSymlink,
  resolveSafeChildPath,
  resolveSingleSegmentChild,
  sanitizeDatasetName,
  scanDatasetStats,
} from './utils.js';

export type DatasetRecordWithImages = DatasetRecord & { imageCount: number; broken?: boolean; deleteTag?: string };

export interface DatasetStoreHelpers {
  getRoot(): string;
  readDatasetRecord(root: string, name: string, includeDeleteTag?: boolean): DatasetRecordWithImages | null;
  resolveExistingDir(rawName: string | undefined): { dir: string; name: string } | PluginHttpResponse;
  listAll(root?: string, includeDeleteTag?: boolean): Promise<DatasetRecordWithImages[]>;
}

export function createDatasetStoreHelpers(ctx: PluginContext): DatasetStoreHelpers {
  const getRoot = (): string => {
    const custom = ctx.settings.get<string>('datasetsDir', '').trim();
    const dir = custom ? path.resolve(custom) : path.join(ctx.appDataRoot, 'datasets');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  const readDatasetRecord = (root: string, name: string, includeDeleteTag = false): DatasetRecordWithImages | null => {
    const full = resolveSingleSegmentChild(root, name);
    if (!full) return null;
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(full);
    } catch {
      return null;
    }
    const isLink = lst.isSymbolicLink();
    let targetPath: string | null = null;
    let broken = false;
    if (isLink) {
      try {
        targetPath = fs.realpathSync(full);
      } catch {
        targetPath = null;
        broken = true;
      }
    } else if (!lst.isDirectory()) {
      return null;
    }
    const importMode = isLink ? 'junction' : 'folder';
    const deleteTag = includeDeleteTag ? datasetDeleteTag(root, name, importMode) : undefined;
    const stats = broken ? { fileCount: 0, imageCount: 0, totalBytes: 0 } : scanDatasetStats(full);
    const currentTag = deleteTag && datasetDeleteTag(root, name, importMode) === deleteTag ? deleteTag : undefined;
    return {
      id: name,
      name,
      localPath: full,
      importMode,
      sourcePath: targetPath,
      fileCount: stats.fileCount,
      imageCount: stats.imageCount,
      totalBytes: stats.totalBytes,
      createdAt: Math.floor(lst.birthtimeMs || lst.mtimeMs),
      ...(broken ? { broken: true } : {}),
      ...(currentTag ? { deleteTag: currentTag } : {}),
    };
  };

  const resolveExistingDir = (rawName: string | undefined): { dir: string; name: string } | PluginHttpResponse => {
    const name = rawName || '';
    const dir = resolveSingleSegmentChild(getRoot(), name);
    if (!dir || !pathExistsOrSymlink(dir)) {
      return { status: 404, body: { ok: false, error: '数据集不存在' } };
    }
    if (!fs.existsSync(dir)) {
      return { status: 404, body: { ok: false, error: '数据集链接目标已失效（源文件夹不存在）' } };
    }
    return { dir, name };
  };

  const listAll = async (root = getRoot(), includeDeleteTag = false): Promise<DatasetRecordWithImages[]> => {
    const out: DatasetRecordWithImages[] = [];
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (ent.name.startsWith('.') || ent.name.startsWith('_')) continue;
      const rec = readDatasetRecord(root, ent.name, includeDeleteTag);
      if (rec) out.push(rec);
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  };

  return { getRoot, readDatasetRecord, resolveExistingDir, listAll };
}

export function registerBaseDatasetRoutes(
  ctx: PluginContext,
  store: DatasetStoreHelpers,
  undoStore: CaptionUndoStore,
): void {
  ctx.registerRoute({
    method: 'GET',
    path: '/list',
    handler: async () => {
      const root = store.getRoot();
      return { body: { root, datasets: await store.listAll(root, true) } };
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/import-folder',
    handler: async (req) => {
      const body = (req.body ?? {}) as { sourcePath?: string; datasetName?: string; mode?: 'link' | 'copy' };
      const rawSrc = (body.sourcePath || '').trim().replace(/^["']|["']$/g, '');
      if (!rawSrc) return { status: 400, body: { ok: false, error: '请选择本机文件夹路径' } };
      const src = path.resolve(rawSrc);
      if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
        return { status: 400, body: { ok: false, error: `找不到源文件夹：${src}` } };
      }
      const name = sanitizeDatasetName(body.datasetName?.trim() || path.basename(src));
      if (!name) return { status: 400, body: { ok: false, error: '数据集名称无效' } };
      const root = store.getRoot();
      const dst = resolveSingleSegmentChild(root, name);
      if (!dst) return { status: 400, body: { ok: false, error: '非法目标路径' } };
      if (isSameOrNested(src, root) || isSameOrNested(src, dst)) {
        return { status: 400, body: { ok: false, error: '源文件夹不能与数据集根目录重叠或互相嵌套' } };
      }
      if (pathExistsOrSymlink(dst)) {
        return { status: 409, body: { ok: false, error: `数据集「${name}」已存在` } };
      }
      const mode = body.mode === 'copy' ? 'copy' : 'link';
      if (mode === 'link') {
        fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
      } else {
        try {
          await fs.promises.cp(src, dst, { recursive: true });
        } catch (err) {
          fs.rmSync(dst, { recursive: true, force: true });
          return { status: 500, body: { ok: false, error: `复制文件夹失败：${err instanceof Error ? err.message : String(err)}` } };
        }
      }
      invalidateDatasetHealthCache(dst);
      ctx.events.emit({ type: 'dataset.changed' });
      return { body: { ok: true, name, mode, path: dst } };
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/import-zip',
    handler: async (req) => {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return { status: 400, body: { ok: false, error: '请上传有效的 .zip / .tar / .tar.gz 压缩包' } };
      }
      const filename = req.query.filename || 'dataset.zip';
      const rawName = req.query.datasetName || filename.replace(/\.(zip|tar\.gz|tgz|tar)$/i, '');
      const name = sanitizeDatasetName(rawName);
      if (!name) return { status: 400, body: { ok: false, error: '数据集名称无效' } };
      const dst = resolveSingleSegmentChild(store.getRoot(), name);
      if (!dst) return { status: 400, body: { ok: false, error: '非法路径' } };
      if (pathExistsOrSymlink(dst)) return { status: 409, body: { ok: false, error: `数据集「${name}」已存在` } };
      fs.mkdirSync(dst, { recursive: true });
      try {
        const extracted = /\.(tar\.gz|tgz|tar)$/i.test(filename)
          ? await extractTarArchiveSafely(req.body, filename, dst)
          : extractZipArchiveSafely(req.body, dst);
        invalidateDatasetHealthCache(dst);
        ctx.events.emit({ type: 'dataset.changed' });
        return { body: { ok: true, name, extractedFiles: extracted } };
      } catch (err) {
        fs.rmSync(dst, { recursive: true, force: true });
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }
    },
  });

  ctx.registerRoute({
    method: 'DELETE',
    path: '/:name',
    handler: async (req) => {
      const headers = req.headers ?? {};
      const ifMatch = headers['if-match'];
      const tag = typeof ifMatch === 'string' ? /^"([a-f0-9]{64})"$/.exec(ifMatch)?.[1] : undefined;
      if (!tag && (ifMatch !== undefined || headers['x-stelaxis-plugin-activation'] !== undefined)) {
        return { status: 428, body: { ok: false, code: 'DATASET_DELETE_STALE', error: '请重新打开数据集的移除确认' } };
      }
      const root = store.getRoot();
      const name = req.params.name || '';
      const dst = resolveSingleSegmentChild(root, name);
      if (!dst || (!tag && !pathExistsOrSymlink(dst))) return { status: 404, body: { ok: false, error: '数据集不存在' } };
      try {
        const { action } = removeConfirmedDataset(root, name, tag);
        invalidateDatasetHealthCache(dst);
        undoStore.clear(dst);
        ctx.events.emit({ type: 'dataset.changed' });
        return { body: { ok: true, action } };
      } catch (error) {
        if (!(error instanceof DatasetDeleteConflict)) throw error;
        return { status: 412, body: { ok: false, code: 'DATASET_DELETE_STALE', error: error.message } };
      }
    },
  });

  const serveImage = async (datasetName: string, relFile: string): Promise<PluginHttpResponse> => {
    const dir = resolveSingleSegmentChild(store.getRoot(), datasetName);
    if (!dir || !fs.existsSync(dir)) return { status: 400, body: { error: '非法数据集' } };
    const img = resolveSafeChildPath(dir, relFile);
    if (!img || !fs.existsSync(img)) return { status: 404, body: { error: '图片不存在' } };
    const ext = path.extname(img).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) return { status: 403, body: { error: '仅允许访问图片文件' } };
    try {
      if (!fs.statSync(img).isFile() || !isPathContainedReal(dir, img)) {
        return { status: 404, body: { error: '目标不是合法图片文件' } };
      }
    } catch {
      return { status: 404, body: { error: '图片不可读取' } };
    }
    return {
      status: 200,
      headers: { 'Content-Type': getImageMime(ext), 'Cache-Control': 'public, max-age=60' },
      body: await fs.promises.readFile(img),
    };
  };

  ctx.registerRoute({
    method: 'GET',
    path: '/:name/image',
    handler: async (req) => serveImage(req.params.name || '', req.query.file || ''),
  });

  ctx.registerRoute({
    method: 'GET',
    path: '/:name/image/:filename',
    handler: async (req) => serveImage(req.params.name || '', req.params.filename || ''),
  });
}
