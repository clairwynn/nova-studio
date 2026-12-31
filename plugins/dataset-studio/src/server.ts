import './imageWorkerEntry.js';
import { stopImageWorker } from './imageWorker.js';
import { registerAlbum, guardDatasetRoutes } from './albumRoutes.js';
import fs from 'node:fs';
import {captureImage,commitLegacyCaption} from './captionCommit.js';
import path from 'node:path';
import { z } from 'zod';
import { pairInfo } from './albumIndex.js';
import { albumOverviewAsync } from './albumOverview.js';
import {
  defineServerPlugin,
  type DatasetProvider,
  type PluginContext,
} from '@stelaxis/plugin-sdk';
import {
  getDatasetHealthCached, getDatasetItemsFresh, invalidateDatasetHealthCache,
  type DatasetHealthReport,
} from './analyzer.js';
import {
  CaptionBatchPayloadSchema,
  CaptionReadError,
  CaptionUndoConflictError,
  createCaptionUndoStore,
  INVALID_UTF8_ERROR_CODE,
} from './captionBatch.js';
import { runCaptionBatchAsync, undoLastCaptionBatchAsync } from './captionBatchAsync.js';
import { readCaptionFileAtPathAsync } from './captionIoAsync.js';
import { createDatasetStoreHelpers, registerBaseDatasetRoutes } from './datasetRoutes.js';
import { analyzeDatasetDuplicates } from './dedupe.js';
import {
  IMAGE_EXTS, isPathContainedReal, resolveSafeChildPath, resolveSingleSegmentChild,
  UNSAFE_SYMLINK_ERROR_CODE,
  UnsafeCaptionPathError,
} from './utils.js';

const captionUpdateBodySchema = z.object({ filename: z.string().refine((s) => s.trim().length > 0), caption: z.string() }).strict();
const dedupeBodySchema = z.object({ includeNear: z.boolean().optional() }).strict();

export interface DatasetStudioProvider extends DatasetProvider {
  getDatasetHealth(idOrName: string): Promise<DatasetHealthReport | null>;
}

export default defineServerPlugin({
  activate(ctx: PluginContext) {
    const undoStore = createCaptionUndoStore();
    const store = createDatasetStoreHelpers(ctx);

    ctx.subscriptions.push({
      dispose: async () => {
        undoStore.clear();
        invalidateDatasetHealthCache();
        await stopImageWorker();
      },
    });

    const album = registerAlbum(ctx,store,undoStore);
    ctx = guardDatasetRoutes(ctx);
    const provider: DatasetStudioProvider = {
      ...album.extension,
      id: ctx.pluginId,
      listDatasets: () => store.listAll(),
      getDataset: async (idOrName) => {
        const rec = await store.readDatasetRecord(store.getRoot(), idOrName);
        if (!rec || rec.broken) return null;
        return rec;
      },
      getDatasetHealth: async (idOrName) => {
        const rec = await store.readDatasetRecord(store.getRoot(), idOrName);
        if (!rec || rec.broken) return null;
        return (await getDatasetHealthCached(rec.localPath)).report;
      },
    };
    ctx.registry.registerDatasetProvider(provider);

    ctx.registerDiagnostic(async () => {
      const root = store.getRoot();
      const items = await store.listAll();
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
    registerBaseDatasetRoutes(ctx, store, undoStore);
    ctx.registerRoute({
      method: 'GET',
      path: '/:name/items',
      handler: async (req) => {
        const resolved = store.resolveExistingDir(req.params.name);
        if (!('dir' in resolved)) return resolved;
        const items = await getDatasetItemsFresh(resolved.dir);
        return { body: { name: resolved.name, items } };
      },
    });
    ctx.registerRoute({
      method: 'GET',
      path: '/:name/health',
      handler: async (req) => {
        const resolved = store.resolveExistingDir(req.params.name);
        if (!('dir' in resolved)) return resolved;
        const { report, cached } = await getDatasetHealthCached(resolved.dir);
        return {
          status: 200,
          headers: { 'X-Stelaxis-Cache': cached ? 'HIT' : 'MISS' },
          body: { ...report, name: resolved.name, undoAvailable: undoStore.hasUndo(resolved.dir) },
        };
      },
    });
    ctx.registerRoute({
      method: 'PUT',
      path: '/:name/caption',
      handler: async (req) => {
        const resolved = store.resolveExistingDir(req.params.name);
        if (!('dir' in resolved)) return resolved;
        const parsedBody = captionUpdateBodySchema.safeParse(req.body ?? {});
        if (!parsedBody.success) return { status: 400, body: { ok: false, error: '缺少或无效的参数' } };
        const body = parsedBody.data;
        const key=body.filename.replaceAll('\\','/');
        if(pairInfo(key)||/\.(mp4|webm|mov)$/i.test(key)){
          const item=await album.cache.preview(album.dir(resolved.name),key);
          if(item&&(item.kind==='pair'||item.kind==='video')){
            if(!item.captionEditable)return {status:422,body:{ok:false,code:item.captionErrorCode,error:item.captionError}};
            await album.saveCaption(resolved.name,item.filename,body.caption,item.revision,req.signal);
            const hasCaption=Boolean(body.caption.trim());
            return {body:{ok:true,hasCaptionFile:true,hasCaption,captionStatus:hasCaption?'ok':'empty',captionEditable:true}};
          }
        }
        const root=album.dir(resolved.name);
        const imgPath = resolveSafeChildPath(root, body.filename);
        if (!imgPath) return { status: 400, body: { ok: false, error: '非法文件名' } };
        if (!IMAGE_EXTS.has(path.extname(imgPath).toLowerCase())) {
          return { status: 400, body: { ok: false, error: '仅允许为支持的图片文件编辑标注' } };
        }
        let imgIsFile = false;
        try { imgIsFile = fs.statSync(imgPath).isFile(); } catch { imgIsFile = false; }
        if (!imgIsFile || !isPathContainedReal(root, imgPath)) {
          return { status: 404, body: { ok: false, error: '目标图片不存在或越出数据集目录' } };
        }
        const capFileName = `${path.basename(imgPath, path.extname(imgPath))}.txt`;
        const capPath = resolveSingleSegmentChild(path.dirname(imgPath), capFileName);
        if (!capPath) return { status: 400, body: { ok: false, error: '非法标注文件名' } };
        const checkImage=captureImage(root,imgPath);
        const existingCap = await readCaptionFileAtPathAsync(root, capPath);
        if (existingCap.unsafeSymlink || !existingCap.capPath) {
          invalidateDatasetHealthCache(root);
          return { status: 400, body: { ok: false, code: UNSAFE_SYMLINK_ERROR_CODE, error: '检测到符号链接或越界标注文件，已拒绝保存以保护原件' } };
        }
        if (existingCap.readError) {
          invalidateDatasetHealthCache(root);
          const status = existingCap.readError.code === INVALID_UTF8_ERROR_CODE ? 422 : 500;
          return { status, body: { ok: false, code: existingCap.readError.code, error: existingCap.readError.message } };
        }
        try {
          await commitLegacyCaption(root,existingCap.capPath,existingCap.rawBytes,body.caption,{
            guard:()=>album.guard(resolved.name,root), checkImage, signal:req.signal,
            publish:()=>invalidateDatasetHealthCache(root),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = err instanceof UnsafeCaptionPathError
            ? UNSAFE_SYMLINK_ERROR_CODE
            : (err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '');
          return { status: err instanceof UnsafeCaptionPathError ? 400 : 500, body: { ok: false, ...(code ? { code } : {}), error: msg } };
        }
        const hasCaption = body.caption.trim().length > 0;
        return {
          status: 200,
          body: { ok: true, hasCaptionFile: true, hasCaption, captionStatus: hasCaption ? 'ok' : 'empty', captionEditable: true },
        };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/:name/captions/batch',
      handler: async (req) => {
        const resolved = store.resolveExistingDir(req.params.name);
        if (!('dir' in resolved)) return resolved;
        const parsed = CaptionBatchPayloadSchema.safeParse(req.body);
        if (!parsed.success) {
          return { status: 400, body: { ok: false, error: parsed.error.message, issues: parsed.error.issues } };
        }
        try {
          if ((await albumOverviewAsync(resolved.dir)).kinds.some(kind => kind !== 'image')) {
            const rows=await album.list(resolved.name);
            const result=await album.batch(resolved.name,rows,parsed.data,undefined,req.signal);
            return {body:{ok:true,action:parsed.data.action,dryRun:parsed.data.dryRun,totalScanned:rows.length,
              affectedCount:result.affectedCount,skippedCount:rows.length-result.affectedCount,skippedUnsafeFiles:[],
              previews:result.previews.slice(0,5),undoAvailable:undoStore.hasUndo(resolved.dir)}};
          }
          const root=album.dir(resolved.name);
          const result=await runCaptionBatchAsync(root,parsed.data,undoStore,{signal:req.signal,guard:()=>album.guard(resolved.name,root)});
          if (!result.dryRun && result.affectedCount > 0) ctx.events.emit({ type: 'dataset.changed' });
          return { body: result };
        } catch (err) {
          if (err instanceof UnsafeCaptionPathError) {
            return { status: 400, body: { ok: false, error: err.message, unsafeFiles: err.unsafePaths } };
          }
          if (err instanceof CaptionReadError) {
            const isEncodingError =
              err.failures.length > 0 && err.failures.every((f) => f.code === INVALID_UTF8_ERROR_CODE);
            return {
              status: isEncodingError ? 422 : 500,
              body: { ok: false, error: err.message, code: err.code, failedFiles: err.failures },
            };
          }
          return { status: 500, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/:name/captions/undo',
      handler: async (req) => {
        const resolved = store.resolveExistingDir(req.params.name);
        if (!('dir' in resolved)) return resolved;
        try {
          const root=album.dir(resolved.name);
          const result=await undoLastCaptionBatchAsync(root,undoStore,{signal:req.signal,guard:()=>album.guard(resolved.name,root)});
          if (!result) return { status: 404, body: { ok: false, error: '没有可撤销的批量标注操作' } };
          ctx.events.emit({ type: 'dataset.changed' });
          return { body: result };
        } catch (err) {
          const undoAvailable = undoStore.hasUndo(resolved.dir);
          if (err instanceof UnsafeCaptionPathError) {
            return {
              status: 400,
              body: { ok: false, error: err.message, unsafeFiles: err.unsafePaths, undoAvailable },
            };
          }
          if (err instanceof CaptionUndoConflictError) {
            return {
              status: 409,
              body: {
                ok: false,
                error: err.message,
                code: 'UNDO_CONFLICT',
                snapshotId: err.snapshotId,
                conflicts: err.conflicts,
                undoAvailable,
              },
            };
          }
          const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
          return {
            status: 500,
            body: {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
              ...(code ? { code } : {}),
              undoAvailable,
            },
          };
        }
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/:name/dedupe',
      handler: async (req) => {
        const resolved = store.resolveExistingDir(req.params.name);
        if (!('dir' in resolved)) return resolved;
        const parsedBody = dedupeBodySchema.safeParse(req.body ?? {});
        if (!parsedBody.success) {
          const isNonObj = parsedBody.error.issues.some((i) => i.path.length === 0 && i.code === 'invalid_type');
          const isIncludeNear = parsedBody.error.issues.some((i) => i.path[0] === 'includeNear');
          return { status: 400, body: { ok: false, error: isNonObj ? '请求体必须为 JSON 对象' : isIncludeNear ? 'includeNear 必须为布尔值' : '请求参数无效' } };
        }
        const report = await analyzeDatasetDuplicates(resolved.dir, { includeNear: parsedBody.data.includeNear ?? true });
        return { body: { ok: true, name: resolved.name, ...report } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/:name/ready-for-train',
      handler: async (req) => {
        const resolved = store.resolveExistingDir(req.params.name);
        if (!('dir' in resolved)) return resolved;
        const rec = await store.readDatasetRecord(store.getRoot(), resolved.name);
        if (!rec || rec.broken) {
          return { status: 404, body: { ok: false, error: '数据集不存在或链接已失效' } };
        }
        ctx.events.emit({ type: 'dataset.ready_for_train', datasetId: rec.id, datasetName: rec.name });
        return {
          body: {
            ok: true,
            datasetId: rec.id,
            datasetName: rec.name,
            targetPath: `/p/stelaxis.trainer-studio?dataset=${encodeURIComponent(rec.id)}`,
          },
        };
      },
    });
  },
});
