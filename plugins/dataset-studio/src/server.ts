import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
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
  getImageMime,
  IMAGE_EXTS,
  isPathContainedReal,
  isSameOrNested,
  pathExistsOrSymlink,
  resolveSafeChildPath,
  resolveSingleSegmentChild,
  safeDeleteDatasetDir,
  sanitizeDatasetName,
  scanDatasetItems,
  scanDatasetStats,
  validateArchiveEntryPath,
} from './utils.js';

const MAX_ARCHIVE_FILES = 20_000;
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

function runTar(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('tar', args, { timeout: 180_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout || '', stderr: stderr || (err?.message ?? '') });
    });
  });
}

async function extractTarArchiveSafely(buf: Buffer, filename: string, dst: string): Promise<number> {
  const tmpFile = path.join(os.tmpdir(), `nova-ds-${Date.now()}-${Math.random().toString(36).slice(2, 6)}${path.extname(filename) || '.tar'}`);
  fs.writeFileSync(tmpFile, buf);
  try {
    const verboseRes = await runTar(['-tvf', tmpFile]);
    if (!verboseRes.ok) throw new Error(`读取 tar 压缩包元数据失败：${verboseRes.stderr}`);
    const vLines = verboseRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (vLines.length > MAX_ARCHIVE_FILES) {
      throw new Error(`压缩包条目数超出上限（${MAX_ARCHIVE_FILES}）`);
    }
    let declaredBytes = 0;
    for (const line of vLines) {
      const entryType = line[0];
      if (entryType !== '-' && entryType !== 'd') {
        throw new Error(`压缩包包含不安全的符号链接/硬链接或特殊设备条目，已拦截：${line.slice(0, 120)}`);
      }
      const cols = line.split(/\s+/);
      // bsdtar: mode links owner group size ... ; GNU tar: mode owner/group size ...
      const sizeStr = /^\d+$/.test(cols[1] || '') ? cols[4] : cols[2];
      const sz = Number(sizeStr);
      if (Number.isFinite(sz) && sz > 0) {
        declaredBytes += sz;
        if (declaredBytes > MAX_ARCHIVE_BYTES) {
          throw new Error('压缩包声明解压体积超过 2 GiB 安全限制');
        }
      }
    }

    const listRes = await runTar(['-tf', tmpFile]);
    if (!listRes.ok) throw new Error(`读取 tar 压缩包失败：${listRes.stderr}`);
    const entries = listRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (entries.length > MAX_ARCHIVE_FILES) {
      throw new Error(`压缩包条目数超出上限（${MAX_ARCHIVE_FILES}）`);
    }
    for (const entry of entries) {
      validateArchiveEntryPath(dst, entry);
    }
    const extRes = await runTar(['-xf', tmpFile, '-C', dst]);
    if (!extRes.ok) throw new Error(`解压 tar 压缩包失败：${extRes.stderr}`);
    const stats = scanDatasetStats(dst);
    if (stats.totalBytes > MAX_ARCHIVE_BYTES) {
      throw new Error('压缩包解压体积超过 2 GiB 安全限制');
    }
    return stats.fileCount;
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

export default defineServerPlugin({
  activate(ctx: PluginContext) {
    const getRoot = (): string => {
      const custom = ctx.settings.get<string>('datasetsDir', '').trim();
      const dir = custom ? path.resolve(custom) : path.join(ctx.appDataRoot, 'datasets');
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };

    const readDatasetRecord = (
      root: string,
      name: string,
    ): (DatasetRecord & { imageCount: number; broken?: boolean }) | null => {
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
      const stats = broken ? { fileCount: 0, imageCount: 0, totalBytes: 0 } : scanDatasetStats(full);
      return {
        id: name,
        name,
        localPath: full,
        importMode: isLink ? 'junction' : 'folder',
        sourcePath: targetPath,
        fileCount: stats.fileCount,
        imageCount: stats.imageCount,
        totalBytes: stats.totalBytes,
        createdAt: Math.floor(lst.birthtimeMs || lst.mtimeMs),
        ...(broken ? { broken: true } : {}),
      };
    };

    const listAll = async (): Promise<(DatasetRecord & { imageCount: number; broken?: boolean })[]> => {
      const root = getRoot();
      const out: (DatasetRecord & { imageCount: number; broken?: boolean })[] = [];
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (ent.name.startsWith('.')) continue;
        const rec = readDatasetRecord(root, ent.name);
        if (rec) out.push(rec);
      }
      return out.sort((a, b) => b.createdAt - a.createdAt);
    };

    const provider: DatasetProvider = {
      id: ctx.pluginId,
      listDatasets: () => listAll(),
      getDataset: async (idOrName) => {
        const rec = readDatasetRecord(getRoot(), idOrName);
        if (!rec || rec.broken) return null;
        return rec;
      },
    };
    ctx.registry.registerDatasetProvider(provider);
    ctx.registerDiagnostic(async () => {
      const root = getRoot();
      const items = await listAll();
      return [
        {
          id: 'datasets',
          label: '本地数据集目录',
          ok: Boolean(root),
          severity: 'ok',
          detail: `${root}（${items.length} 个数据集）`,
        },
      ];
    });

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
            return {
              status: 500,
              body: { ok: false, error: `复制文件夹失败：${err instanceof Error ? err.message : String(err)}` },
            };
          }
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
          return { status: 400, body: { ok: false, error: '请上传有效的 .zip / .tar / .tar.gz 压缩包' } };
        }
        const filename = req.query.filename || 'dataset.zip';
        const rawName = req.query.datasetName || filename.replace(/\.(zip|tar\.gz|tgz|tar)$/i, '');
        const name = sanitizeDatasetName(rawName);
        if (!name) return { status: 400, body: { ok: false, error: '数据集名称无效' } };
        const root = getRoot();
        const dst = resolveSingleSegmentChild(root, name);
        if (!dst) return { status: 400, body: { ok: false, error: '非法路径' } };
        if (pathExistsOrSymlink(dst)) return { status: 409, body: { ok: false, error: `数据集「${name}」已存在` } };

        fs.mkdirSync(dst, { recursive: true });
        try {
          let extracted = 0;
          if (/\.(tar\.gz|tgz|tar)$/i.test(filename)) {
            extracted = await extractTarArchiveSafely(req.body, filename, dst);
          } else {
            const zip = new AdmZip(req.body);
            const entries = zip.getEntries();
            if (entries.length > MAX_ARCHIVE_FILES) {
              throw new Error(`压缩包条目数超出上限（${MAX_ARCHIVE_FILES}）`);
            }
            let totalBytes = 0;
            for (const entry of entries) {
              const unixMode = (entry.header.attr >>> 16) & 0o170000;
              if (unixMode === 0o120000) {
                throw new Error(`ZIP 压缩包包含符号链接条目，已拦截：${entry.entryName}`);
              }
              const isUtf8 = (entry.header.flags & 0x800) !== 0;
              const entryName = decodeZipEntryName(entry.rawEntryName, isUtf8);
              const target = validateArchiveEntryPath(dst, entryName);
              if (!target) continue;
              if (entry.isDirectory) {
                fs.mkdirSync(target, { recursive: true });
              } else {
                const declaredSize = Number(entry.header.size);
                if (Number.isFinite(declaredSize) && totalBytes + declaredSize > MAX_ARCHIVE_BYTES) {
                  throw new Error('压缩包解压体积超过 2 GiB 安全限制');
                }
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
        const dst = resolveSingleSegmentChild(getRoot(), req.params.name || '');
        if (!dst || !pathExistsOrSymlink(dst)) {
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
        const dir = resolveSingleSegmentChild(getRoot(), req.params.name || '');
        if (!dir || !pathExistsOrSymlink(dir)) {
          return { status: 404, body: { ok: false, error: '数据集不存在' } };
        }
        if (!fs.existsSync(dir)) {
          return { status: 404, body: { ok: false, error: '数据集链接目标已失效（源文件夹不存在）' } };
        }
        const items = scanDatasetItems(dir);
        return { body: { name: req.params.name, items } };
      },
    });

    ctx.registerRoute({
      method: 'PUT',
      path: '/:name/caption',
      handler: async (req) => {
        const dir = resolveSingleSegmentChild(getRoot(), req.params.name || '');
        const body = (req.body ?? {}) as { filename?: unknown; caption?: unknown };
        if (!dir || typeof body.filename !== 'string' || !body.filename.trim() || typeof body.caption !== 'string') {
          return { status: 400, body: { ok: false, error: '缺少或无效的参数' } };
        }
        if (!fs.existsSync(dir)) {
          return { status: 404, body: { ok: false, error: '数据集不存在或链接已失效' } };
        }
        const imgPath = resolveSafeChildPath(dir, body.filename);
        if (!imgPath) return { status: 400, body: { ok: false, error: '非法文件名' } };
        const ext = path.extname(imgPath).toLowerCase();
        if (!IMAGE_EXTS.has(ext)) {
          return { status: 400, body: { ok: false, error: '仅允许为支持的图片文件编辑标注' } };
        }
        if (!fs.existsSync(imgPath) || !fs.statSync(imgPath).isFile() || !isPathContainedReal(dir, imgPath)) {
          return { status: 404, body: { ok: false, error: '目标图片不存在或越出数据集目录' } };
        }
        const capFileName = `${path.basename(imgPath, path.extname(imgPath))}.txt`;
        const capPath = resolveSingleSegmentChild(path.dirname(imgPath), capFileName);
        if (!capPath) return { status: 400, body: { ok: false, error: '非法标注文件名' } };
        fs.writeFileSync(capPath, body.caption, 'utf8');
        return { body: { ok: true } };
      },
    });

    const serveImage = async (datasetName: string, relFile: string) => {
      const dir = resolveSingleSegmentChild(getRoot(), datasetName);
      if (!dir || !fs.existsSync(dir)) return { status: 400, body: { error: '非法数据集' } };
      const img = resolveSafeChildPath(dir, relFile);
      if (!img || !fs.existsSync(img)) return { status: 404, body: { error: '图片不存在' } };
      const ext = path.extname(img).toLowerCase();
      if (!IMAGE_EXTS.has(ext)) {
        return { status: 403, body: { error: '仅允许访问图片文件' } };
      }
      try {
        if (!fs.statSync(img).isFile() || !isPathContainedReal(dir, img)) {
          return { status: 404, body: { error: '目标不是合法图片文件' } };
        }
      } catch {
        return { status: 404, body: { error: '图片不可读取' } };
      }
      const mime = getImageMime(ext);
      return {
        status: 200,
        headers: { 'Content-Type': mime, 'Cache-Control': 'public, max-age=60' },
        body: await fs.promises.readFile(img),
      };
    };

    // Supports nested relative paths like ?file=sub/img01.png
    ctx.registerRoute({
      method: 'GET',
      path: '/:name/image',
      handler: async (req) => serveImage(req.params.name || '', req.query.file || ''),
    });

    // Legacy single-segment image route kept for compatibility
    ctx.registerRoute({
      method: 'GET',
      path: '/:name/image/:filename',
      handler: async (req) => serveImage(req.params.name || '', req.params.filename || ''),
    });
  },
});
