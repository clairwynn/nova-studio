import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import {
  defineServerPlugin,
  type DatasetProvider,
  type DatasetRecord,
  type PluginContext,
} from '@nova/plugin-sdk';
import {
  decodeZipEntryName,
  IMAGE_EXTS,
  isSameOrNested,
  resolveSafeChildPath,
  safeDeleteDatasetDir,
  sanitizeDatasetName,
  scanDatasetStats,
  validateArchiveEntryPath,
} from './utils.js';

const MAX_ARCHIVE_FILES = 20_000;
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

export default defineServerPlugin({
  activate(ctx: PluginContext) {
    const getRoot = (): string => {
      const custom = ctx.settings.get<string>('datasetsDir', '').trim();
      const dir = custom ? path.resolve(custom) : path.join(ctx.appDataRoot, 'datasets');
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };

    const listAll = async (): Promise<(DatasetRecord & { imageCount: number })[]> => {
      const root = getRoot();
      const out: (DatasetRecord & { imageCount: number })[] = [];
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (ent.name.startsWith('.')) continue;
        const full = path.join(root, ent.name);
        let lst: fs.Stats;
        try {
          lst = fs.lstatSync(full);
        } catch {
          continue;
        }
        const isLink = lst.isSymbolicLink();
        let targetPath: string | null = null;
        if (isLink) {
          try {
            targetPath = fs.realpathSync(full);
          } catch {
            targetPath = null;
          }
        } else if (!lst.isDirectory()) {
          continue;
        }
        const stats = scanDatasetStats(full);
        out.push({
          id: ent.name,
          name: ent.name,
          localPath: full,
          importMode: isLink ? 'junction' : 'folder',
          sourcePath: targetPath,
          fileCount: stats.fileCount,
          imageCount: stats.imageCount,
          totalBytes: stats.totalBytes,
          createdAt: Math.floor(lst.birthtimeMs || lst.mtimeMs),
        });
      }
      return out.sort((a, b) => b.createdAt - a.createdAt);
    };

    const provider: DatasetProvider = {
      id: ctx.pluginId,
      listDatasets: () => listAll(),
      getDataset: async (idOrName) => {
        const items = await listAll();
        return items.find((d) => d.id === idOrName || d.name === idOrName) ?? null;
      },
    };
    ctx.registry.registerDatasetProvider(provider);

    ctx.registerRoute({
      method: 'GET',
      path: '/list',
      handler: async () => ({ body: { root: getRoot(), datasets: await listAll() } }),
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

        const root = getRoot();
        const dst = resolveSafeChildPath(root, name);
        if (!dst) return { status: 400, body: { ok: false, error: '非法目标路径' } };
        if (isSameOrNested(src, root) || isSameOrNested(src, dst)) {
          return { status: 400, body: { ok: false, error: '源文件夹不能与数据集根目录重叠或互相嵌套' } };
        }
        if (fs.existsSync(dst)) {
          return { status: 409, body: { ok: false, error: `数据集「${name}」已存在` } };
        }

        const mode = body.mode === 'copy' ? 'copy' : 'link';
        if (mode === 'link') {
          fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
        } else {
          fs.cpSync(src, dst, { recursive: true });
        }
        ctx.events.emit({ type: 'dataset.changed' });
        return { body: { ok: true, name, mode, path: dst } };
      },
    });

    ctx.registerRoute({
      method: 'POST',
      path: '/import-zip',
      handler: async (req) => {
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          return { status: 400, body: { ok: false, error: '请上传有效的 .zip 压缩包' } };
        }
        const rawName = req.query.datasetName || (req.query.filename || 'dataset').replace(/\.zip$/i, '');
        const name = sanitizeDatasetName(rawName);
        if (!name) return { status: 400, body: { ok: false, error: '数据集名称无效' } };
        const root = getRoot();
        const dst = resolveSafeChildPath(root, name);
        if (!dst) return { status: 400, body: { ok: false, error: '非法路径' } };
        if (fs.existsSync(dst)) return { status: 409, body: { ok: false, error: `数据集「${name}」已存在` } };

        fs.mkdirSync(dst, { recursive: true });
        try {
          const zip = new AdmZip(req.body);
          const entries = zip.getEntries();
          if (entries.length > MAX_ARCHIVE_FILES) {
            throw new Error(`压缩包条目数超出上限（${MAX_ARCHIVE_FILES}）`);
          }
          let totalBytes = 0;
          let extracted = 0;
          for (const entry of entries) {
            const isUtf8 = (entry.header.flags & 0x800) !== 0;
            const entryName = decodeZipEntryName(entry.rawEntryName, isUtf8);
            const target = validateArchiveEntryPath(dst, entryName);
            if (!target) continue;
            if (entry.isDirectory) {
              fs.mkdirSync(target, { recursive: true });
            } else {
              const data = entry.getData();
              totalBytes += data.length;
              if (totalBytes > MAX_ARCHIVE_BYTES) {
                throw new Error('压缩包解压体积超过 2 GiB 安全限制');
              }
              fs.mkdirSync(path.dirname(target), { recursive: true });
              fs.writeFileSync(target, data);
              extracted++;
            }
          }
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
        const dst = resolveSafeChildPath(getRoot(), req.params.name || '');
        if (!dst || !fs.existsSync(dst)) {
          return { status: 404, body: { ok: false, error: '数据集不存在' } };
        }
        const action = safeDeleteDatasetDir(dst);
        ctx.events.emit({ type: 'dataset.changed' });
        return { body: { ok: true, action } };
      },
    });

    ctx.registerRoute({
      method: 'GET',
      path: '/:name/items',
      handler: async (req) => {
        const dir = resolveSafeChildPath(getRoot(), req.params.name || '');
        if (!dir || !fs.existsSync(dir)) return { status: 404, body: { ok: false, error: '数据集不存在' } };
        const items: { filename: string; caption: string; size: number }[] = [];
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!ent.isFile()) continue;
          const ext = path.extname(ent.name).toLowerCase();
          if (!IMAGE_EXTS.has(ext)) continue;
          const full = path.join(dir, ent.name);
          const capFile = path.join(dir, `${path.basename(ent.name, ext)}.txt`);
          const caption = fs.existsSync(capFile) ? fs.readFileSync(capFile, 'utf8') : '';
          items.push({ filename: ent.name, caption, size: fs.statSync(full).size });
        }
        return { body: { name: req.params.name, items } };
      },
    });

    ctx.registerRoute({
      method: 'PUT',
      path: '/:name/caption',
      handler: async (req) => {
        const dir = resolveSafeChildPath(getRoot(), req.params.name || '');
        const body = (req.body ?? {}) as { filename?: string; caption?: string };
        if (!dir || !body.filename) return { status: 400, body: { ok: false, error: '缺少参数' } };
        const imgPath = resolveSafeChildPath(dir, body.filename);
        if (!imgPath) return { status: 400, body: { ok: false, error: '非法文件名' } };
        const ext = path.extname(imgPath);
        const capPath = path.join(path.dirname(imgPath), `${path.basename(imgPath, ext)}.txt`);
        fs.writeFileSync(capPath, body.caption ?? '', 'utf8');
        return { body: { ok: true } };
      },
    });

    ctx.registerRoute({
      method: 'GET',
      path: '/:name/image/:filename',
      handler: async (req) => {
        const dir = resolveSafeChildPath(getRoot(), req.params.name || '');
        if (!dir) return { status: 400, body: { error: '非法数据集' } };
        const img = resolveSafeChildPath(dir, req.params.filename || '');
        if (!img || !fs.existsSync(img)) return { status: 404, body: { error: '图片不存在' } };
        const ext = path.extname(img).toLowerCase();
        const mime =
          ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
        return {
          status: 200,
          headers: { 'Content-Type': mime, 'Cache-Control': 'public, max-age=60' },
          body: fs.readFileSync(img),
        };
      },
    });
  },
});
