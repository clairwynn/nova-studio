import { commitZip,registerZipPreviewRoutes } from './zipPreviewRoutes.js';
import { includesNestedZip,prepareZip } from './zipPreview.js';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { albumOverview, albumOverviewAsync } from './albumOverview.js';
import { walkDatasetFilesAsync } from './captionIoAsync.js';
import { mediaFile } from './albumPaths.js';
import type { DatasetRecord, PluginContext, PluginHttpResponse } from '@stelaxis/plugin-sdk';
import { invalidateDatasetHealthCache } from './analyzer.js';
import { extractTarArchiveSafely, extractZipArchiveSafely } from './archiveImport.js';
import type { CaptionUndoStore } from './captionUndo.js';
import { DatasetDeleteConflict, datasetDeleteTag, removeConfirmedDataset } from './datasetDeletion.js';
import {
  getImageMime,
  IMAGE_EXTS,
  isSameOrNested,
  pathExistsOrSymlink,
  resolveSingleSegmentChild,
  sanitizeDatasetName,
} from './utils.js';

export type DatasetRecordWithImages = DatasetRecord & { imageCount: number; broken?: boolean; deleteTag?: string } & Partial<ReturnType<typeof albumOverview>>;

export interface DatasetStoreHelpers {
  getRoot(): string;
  readDatasetRecord(root: string, name: string, includeDeleteTag?: boolean, quick?: boolean): Promise<DatasetRecordWithImages | null>;
  resolveExistingDir(rawName: string | undefined): { dir: string; name: string } | PluginHttpResponse;
  listAll(root?: string, includeDeleteTag?: boolean, quick?: boolean): Promise<DatasetRecordWithImages[]>;
}

export function createDatasetStoreHelpers(ctx: PluginContext): DatasetStoreHelpers {
  const rootPath = (): string => {
    const custom = ctx.settings.get<string>('datasetsDir', '').trim();
    return custom ? path.resolve(custom) : path.join(ctx.appDataRoot, 'datasets');
  };
  const getRoot = (): string => {
    const dir = rootPath();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  const readDatasetRecord = async (root: string, name: string, includeDeleteTag = false, quick = false): Promise<DatasetRecordWithImages | null> => {
    const full = resolveSingleSegmentChild(root, name);
    if (!full) return null;
    let lst: fs.Stats;
    try {
      lst = await fs.promises.lstat(full);
    } catch {
      return null;
    }
    const isLink = lst.isSymbolicLink();
    let targetPath: string | null = null;
    let broken = false;
    if (isLink) {
      try {
        targetPath = await fs.promises.realpath(full);
      } catch {
        targetPath = null;
        broken = true;
      }
    } else if (!lst.isDirectory()) {
      return null;
    }
    const importMode = isLink ? 'junction' : 'folder';
    const deleteTag = includeDeleteTag ? datasetDeleteTag(root, name, importMode) : undefined;
    const emptyStats={fileCount:0,imageCount:0,totalBytes:0};
    let stats:Partial<ReturnType<typeof albumOverview>> = emptyStats;
    if(!broken){
      try{
        if(quick)stats=await albumOverviewAsync(full);
        else{const w=await walkDatasetFilesAsync(full);stats={fileCount:w.totalFiles,imageCount:w.images.length,totalBytes:w.totalBytes};}
      }catch{stats=emptyStats;}
    }
    const currentTag = deleteTag && datasetDeleteTag(root, name, importMode) === deleteTag ? deleteTag : undefined;
    return {
      id: name,
      name,
      localPath: full,
      importMode,
      sourcePath: targetPath,
      ...emptyStats,
      ...stats,
      createdAt: Math.floor(lst.birthtimeMs || lst.mtimeMs),
      ...(broken ? { broken: true } : {}),
      ...(currentTag ? { deleteTag: currentTag } : {}),
    };
  };

  const resolveExistingDir = (rawName: string | undefined): { dir: string; name: string } | PluginHttpResponse => {
    const name = rawName || '';
    const dir = resolveSingleSegmentChild(rootPath(), name);
    if (!dir) return { status: 404, body: { ok: false, error: '数据集不存在' } };
    const lst = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!lst) return { status: 404, body: { ok: false, error: '数据集不存在' } };
    if (lst.isSymbolicLink() && !fs.existsSync(dir)) {
      return { status: 404, body: { ok: false, error: '数据集链接目标已失效（源文件夹不存在）' } };
    }
    return { dir, name };
  };

  const listAll = async (root = getRoot(), includeDeleteTag = false, quick = false): Promise<DatasetRecordWithImages[]> => {
    const out: DatasetRecordWithImages[] = [];
    for (const ent of await fs.promises.readdir(root, { withFileTypes: true })) {
      if (ent.name.startsWith('.') || ent.name.startsWith('_')) continue;
      const rec = await readDatasetRecord(root, ent.name, includeDeleteTag,quick);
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

  const importFolderBodySchema = z.object({
    sourcePath: z.string().optional(),
    datasetName: z.string().optional(),
    mode: z.enum(['link', 'copy']).optional(),
  }).strict();
  const archiveBufferSchema = z.instanceof(Buffer).refine((buf) => buf.length > 0, {
    message: '请上传有效的 .zip / .tar / .tar.gz 压缩包',
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/import-folder',
    handler: async (req) => {
      const parsedBody = importFolderBodySchema.safeParse(req.body ?? {});
      if (!parsedBody.success) {
        return { status: 400, body: { ok: false, error: '请求参数无效' } };
      }
      const body = parsedBody.data;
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
      const origin=fs.realpathSync.native(src),destinationRoot=fs.realpathSync.native(root);
      if (isSameOrNested(origin,destinationRoot)||isSameOrNested(origin,path.join(destinationRoot,name))) {
        return { status: 400, body: { ok: false, error: '源文件夹不能与数据集根目录重叠或互相嵌套' } };
      }
      if (pathExistsOrSymlink(dst)) {
        return { status: 409, body: { ok: false, error: `数据集「${name}」已存在` } };
      }
      const mode = body.mode === 'copy' ? 'copy' : 'link';
      if (mode === 'link') {
        fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
      } else {
        const stage=await fs.promises.mkdtemp(path.join(root,'.incoming-'));
        try {
          const stagedDataset=path.join(stage,'dataset');
          await fs.promises.cp(origin,stagedDataset,{recursive:true,errorOnExist:true,force:false,
            filter:async source=>{
              req.signal?.throwIfAborted();
              if((await fs.promises.lstat(source)).isSymbolicLink())throw new Error('复制导入不能包含内部符号链接');
              return true;
            }});
          req.signal?.throwIfAborted();
          if(pathExistsOrSymlink(dst))return {status:409,body:{ok:false,error:'同名数据集已存在'}};
          fs.renameSync(stagedDataset,dst);
        } catch(err) {
          return {status:400,body:{ok:false,error:err instanceof Error?err.message:'复制文件夹失败'}};
        } finally{
          await fs.promises.rm(stage,{recursive:true,force:true});
        }
      }
      invalidateDatasetHealthCache(dst);
      ctx.events.emit({ type: 'dataset.changed' });
      return { body: { ok: true, name, mode, path: dst } };
    },
  });

  registerZipPreviewRoutes(ctx,store.getRoot);
  ctx.registerRoute({
    method: 'POST',
    path: '/import-zip',
    handler: async (req) => {
      const parsedBody = archiveBufferSchema.safeParse(req.body);
      if (!parsedBody.success) {
        return { status: 400, body: { ok: false, error: '请上传有效的 .zip / .tar / .tar.gz 压缩包' } };
      }
      const archiveBuffer = parsedBody.data;
      const filename = req.query.filename || 'dataset.zip';
      const rawName = req.query.datasetName || filename.replace(/\.(zip|tar\.gz|tgz|tar)$/i, '');
      const name = sanitizeDatasetName(rawName);
      if (!name) return { status: 400, body: { ok: false, error: '数据集名称无效' } };
      const dst = resolveSingleSegmentChild(store.getRoot(), name);
      if (!dst) return { status: 400, body: { ok: false, error: '非法路径' } };
      if (pathExistsOrSymlink(dst)) return { status: 409, body: { ok: false, error: `数据集「${name}」已存在` } };
      if(/\.zip$/i.test(filename)){
        try{
          if(await includesNestedZip(archiveBuffer,req.signal)){
            const root=fs.realpathSync.native(store.getRoot());
            const staged=await prepareZip(root,'legacy',archiveBuffer,filename,name,req.signal);
            try{
              const result=await commitZip(ctx,staged,{mode:'single',name},root,req.signal);
              return {body:{ok:true,name,extractedFiles:result.extractedFiles}};
            }finally{await fs.promises.rm(staged.stage,{recursive:true,force:true}).catch(()=>{});}
          }
        }catch(error){
          return {status:400,body:{ok:false,error:error instanceof Error?error.message:'压缩包导入失败'}};
        }
      }
      const stage=await fs.promises.mkdtemp(path.join(path.dirname(dst),'.incoming-'));
      try {
        const extracted = /\.(tar\.gz|tgz|tar)$/i.test(filename)
          ? await extractTarArchiveSafely(archiveBuffer, filename, stage)
          : await extractZipArchiveSafely(archiveBuffer, stage);
        req.signal?.throwIfAborted();
        if(pathExistsOrSymlink(dst))return {status:409,body:{ok:false,error:'同名数据集已存在'}};
        fs.renameSync(stage,dst);
        invalidateDatasetHealthCache(dst);
        ctx.events.emit({ type: 'dataset.changed' });
        return { body: { ok: true, name, extractedFiles: extracted } };
      } catch (err) {
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }finally{
        await fs.promises.rm(stage,{recursive:true,force:true});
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
    const resolved=store.resolveExistingDir(datasetName);
    if(!('dir'in resolved)||/^[._]/.test(datasetName))return {status:404,body:{error:'数据集不存在'}};
    const key=relFile.replaceAll('\\','/');
    if(key.split('/').some((part,index,parts)=>!part||part.startsWith('.')||index<parts.length-1&&part.startsWith('_')))
      return {status:404,body:{error:'图片不存在'}};
    const ext=path.extname(key).toLowerCase();
    if(!IMAGE_EXTS.has(ext))return {status:403,body:{error:'仅允许访问图片文件'}};
    try{
      const file=mediaFile(fs.realpathSync.native(resolved.dir),key),stat=await fs.promises.stat(file);
      if(!stat.isFile())return {status:404,body:{error:'目标不是合法图片文件'}};
      return {headers:{'Content-Type':getImageMime(ext),'Content-Length':String(stat.size),
        'Cache-Control':'private, max-age=60','X-Content-Type-Options':'nosniff'},body:fs.createReadStream(file)};
    }catch{
      return {status:404,body:{error:'图片不可读取'}};
    }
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
