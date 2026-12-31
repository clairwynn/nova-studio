import fs from 'node:fs/promises';
import path from 'node:path';
import type { ModelPackMeta, PluginContext, TrainingPlanV3, VerifiedModelInventory } from '@stelaxis/plugin-sdk';
import { mediaModality, mediaPackIssue, modalityProblem } from '../datasetModes.js';
import { inspectMediaAlbum, type MediaAlbum } from './mediaAlbum.js';
import { resolveTrainingDataset } from '../trainingDataset.js';
import { record, text } from './compute.js';
import { canonicalModelRole, normalizeModelRoles } from './modelRoles.js';

const image = /\.(?:png|jpe?g|webp|bmp)$/i;
const video = /\.(?:mp4|mkv|avi|mov|webm|gif|m4v)$/i;
export interface TrainingSource {
  id: string; name: string; path: string; captionExt: string; count: number; bytes: number;
  missing: number; repeats: number; isReg: boolean;
  media?: MediaAlbum;
}

/** Match the Python index and the provider's dataset-only archive. */
async function inspectFolder(dir: string, ext: string, signal: AbortSignal) {
  const root = await fs.realpath(dir);
  if (path.parse(root).root === root || !path.isAbsolute(dir) || /^[\\/]{2}/.test(dir)) throw new Error('请选择本机素材子目录');
  const stack = [root];
  let count = 0, missing = 0, bytes = 0;
  while (stack.length) {
    signal.throwIfAborted();
    const current = stack.pop()!;
    const entries = await fs.readdir(current, { withFileTypes: true });
    const members = new Map<string,string>();
    for (const entry of entries) {
      if (entry.name.startsWith('.')||entry.isDirectory())continue;
      const key=entry.name.toLowerCase();
      if (members.has(key)) throw new Error('目录中有仅大小写不同的同名文件');
      members.set(key,entry.name);
    }
    const bases = new Set<string>();
    for (const item of entries) {
      signal.throwIfAborted();
      if (item.name.startsWith('.') || item.isDirectory() && item.name.startsWith('_')) continue;
      if (item.isSymbolicLink()) throw new Error('素材包含链接，请选择常规文件');
      const local = path.join(current, item.name);
      if (item.isDirectory()) { stack.push(local); continue; }
      if (video.test(item.name)) throw new Error('当前家族仅接受静态图片，请将视频抽帧后单独导入');
      if (!image.test(item.name)) continue;
      const st = await fs.lstat(local);
      if (!st.isFile() || !st.size || st.nlink > 1) throw new Error('素材文件为空或包含链接');
      const base = path.parse(item.name).name;
      const parts=path.relative(root,local).split(path.sep);
      if (/_(?:src|tgt)$/i.test(base) || parts.length===2&&/^(source|target)$/i.test(parts[0]!)) {
        throw new Error('当前家族仅接受单张图片，目录含配对素材或未配对的源图');
      }
      if (bases.has(base.toLowerCase())) throw new Error('多张图片使用了同一个标注名');
      bases.add(base.toLowerCase());
      const caption = members.get((base+'.'+ext).toLowerCase());
      if (caption) {
        const side = await fs.lstat(path.join(current, caption));
        if (!side.isFile() || side.isSymbolicLink() || side.nlink > 1 || side.size > 1024 ** 2) throw new Error('标注文件无效或过大');
        const data=await fs.readFile(path.join(current,caption),{signal});
        let content:string;
        try { content=new TextDecoder('utf-8',{fatal:true}).decode(data); }
        catch { throw new Error('标注无法按 UTF-8 读取 · '+caption); }
        if (content.includes('\0')) throw new Error('标注含不可用的二进制内容 · '+caption);
        if (!content.trim()) missing++;
        bytes += side.size;
      } else missing++;
      count++;
      bytes += st.size;
    }
  }
  if (!count) throw new Error('数据集含 0 张有效图片');
  return { path: root, count, missing, bytes };
}

export async function datasetsFor(ctx: PluginContext, plan: TrainingPlanV3, provider: string, signal: AbortSignal, pack?:ModelPackMeta) {
  const issue=mediaPackIssue(pack);
  if(issue)throw new Error(issue);
  const kind=pack?.modality==='video'||pack?.modality==='edit'?pack.modality:undefined;
  if(kind&&(plan.mode!=='engine'||pack?.id!==plan.modelPackId||!provider||
      plan.datasets.some(item=>!item.id||item.localPath||item.captionExt!=='txt'))) {
    throw new Error('视频和配对素材需选择同一插件中的已登记相册，并使用 txt 标注');
  }
  const sources: TrainingSource[] = [];
  for (const item of plan.datasets) {
    if (item.id && item.localPath) throw new Error('数据来源冲突，请使用相册或本机目录其中之一');
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(item.captionExt)||/^(?:jpg|jpeg|png|bmp|webp|gif|mp4|mov|webm|exe|dll|bat|ps1|cmd|py|safetensors|key|pem|env)$/i.test(item.captionExt)) {
      throw new Error('请使用标注文本扩展名');
    }
    const result = await resolveTrainingDataset(ctx, item.id
      ? { datasetId: item.id, datasetProviderId: provider } : { localDatasetPath: item.localPath },{signal});
    if ('error' in result) throw new Error(result.error);
    const { dataset, provider: connection, health } = result;
    if (item.id && dataset.id !== item.id) throw new Error('数据集标识已变化，请重新选择');
    if(health?.truncatedByDepth)throw new Error('相册目录过深，扫描未完成');
    if(health?.unpairedCount)throw new Error('相册含 '+health.unpairedCount+' 个未配对素材');
    const healthMismatch=kind?(health?.modality&&health.modality!==(kind==='video'?'video':'pair')?'相册类型与模型包不匹配':''):
      modalityProblem(health?.modality);
    if(healthMismatch)throw new Error(healthMismatch);
    if (health?.corruptedCount || health?.captionReadErrorCount) throw new Error('相册含损坏图片或无法读取的标注');
    if (!kind&&connection?.listMedia) {
      const media = await connection.listMedia(dataset.id);
      const unpaired=media.filter(item=>item.unpaired).length;
      if(unpaired)throw new Error('相册含 '+unpaired+' 个未配对素材');
      const mismatch=modalityProblem(mediaModality(media));
      if(mismatch)throw new Error(mismatch);
      if(media.some(item=>item.corrupted))throw new Error('相册含损坏素材');
    }
    if(health?.readyForTraining===false&&!health.missingCaptionCount&&!health.emptyCaptionCount&&!health.smallImageCount){
      throw new Error('数据集插件报告素材尚不可训练');
    }
    if(kind&&(!connection||connection.id!==provider))throw new Error('相册插件已变更');
    const folder = kind?await inspectMediaAlbum(connection!,dataset.id,dataset.localPath,kind,signal):
      await inspectFolder(dataset.localPath,item.captionExt,signal);
    if(kind&&health&&health.totalImages!==folder.count)throw new Error('相册清单和体检计数不一致，请刷新');
    if (sources.some(s => s.path === folder.path)) throw new Error('同一素材目录不能重复选择，请使用重复次数字段');
    sources.push({ id: dataset.id, name: dataset.name, captionExt: item.captionExt, repeats: item.repeats,
      isReg: item.isReg, ...folder });
  }
  return sources;
}

export function checkOverrides(plan: Pick<TrainingPlanV3, 'config'>, model: VerifiedModelInventory) {
  const config = plan.config;
  const roots = normalizeModelRoles(model.roots);
  const primary = ['repo', 'transformer'].find(key => roots[key]);
  if (!primary) throw new Error('缺少已核实的主干文件');
  if(model.cloudFiles?.length){
    if(text(config.modelOverridePath)||Array.isArray(config.assets)&&config.assets.length){
      throw new Error('参数含有独立模型覆盖，请在模型页重新核对同一来源');
    }
    return;
  }
  const match = (role: string, file: string, digest?: string) => {
    const base = roots[canonicalModelRole(role)];
    const paths = model.files.filter(f => f.relative === base || f.relative.startsWith(base + '/'));
    if (!file || !base || !paths.length || !path.isAbsolute(file) || !paths.every(f => {
      // An ancestor folder may contain several models. The relative file layout must
      // agree with the exact selection bound to the proof, including a standalone index.
      const suffix = f.relative === base ? [] : f.relative.slice(base.length + 1).split('/');
      if (suffix.some(part => !part || part.startsWith('.') || /[\\:]/.test(part))) return false;
      return path.relative(path.resolve(file, ...suffix), path.resolve(f.localPath)) === '';
    }) || digest && !paths.some(f => f.sha256 === digest.toLowerCase())) {
      throw new Error('覆盖来源与已复验的模型不匹配，请重新选择并核实配套文件');
    }
  };
  if (text(config.modelOverridePath)) match(primary, text(config.modelOverridePath));
  for (const override of Array.isArray(config.assets) ? config.assets : []) {
    const entry = record(override);
    match(text(entry.role), text(entry.path), text(entry.sha256));
  }
}
