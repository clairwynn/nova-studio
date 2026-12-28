import {randomUUID} from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import {z} from 'zod';
import type {ComfyInstallRequest,ComfyInstallResult,PluginContext} from '@stelaxis/plugin-sdk';
import {validateHttpsRepoUrl,validateSafeNodeDirName} from './helpers.js';
import {commonPython,invoke,sha,type Channel} from './remote.js';
import {relative,type ModelDir} from './workflowInspection.js';
import {environmentProgram} from './environmentScript.js';
import {digest} from './backup.js';

const fileKinds={lora:'loras',model:'checkpoints',vae:'vae',text_encoder:'text_encoders',controlnet:'controlnet'} as const;
export const HotRequest=z.object({
  kind:z.enum(['lora','model','vae','text_encoder','controlnet','node']),onConflict:z.enum(['skip','rename']),
  localPath:z.string().min(1).max(1900).optional(),sourceId:z.string().min(1).max(128).optional(),
  sourceIdentity:sha.optional(),expectedSha256:sha.optional(),targetSubdir:z.string().min(1).max(380).optional(),
  repoUrl:z.string().trim().min(1).max(512).optional(),
}).strict().superRefine((r,ctx)=>{
  if([r.localPath,r.sourceId,r.repoUrl].filter(Boolean).length!==1||(r.kind==='node')!==!!r.repoUrl)
    ctx.addIssue({code:'custom',message:'请选择唯一的文件、模型源或节点仓库'});
});
const output=z.object({ok:z.boolean(),installedPath:z.string().optional(),conflict:z.boolean().optional(),
  error:z.string().optional(),refresh:z.boolean().optional()});
const choose=String.raw`
def checked_child(root,name):
    if not name or Path(name).is_absolute() or any(not p or p.startswith('.') for p in name.split('/')):raise ValueError('path')
    target=root/name
    if target.resolve()!=target or not target.is_relative_to(root):raise ValueError('link')
    target.parent.mkdir(parents=True,exist_ok=True)
    return target
def choice(target):
    if not target.exists():return target
    if args['onConflict']!='rename':
        finish(dict(ok=False,conflict=True));raise SystemExit()
    for n in range(1,10000):
        sibling=target.with_name(target.stem+'-'+str(n)+target.suffix)
        if not os.path.lexists(sibling):return sibling
    raise ValueError("collision")
`;
export const publishHot=commonPython+choose+String.raw`
folder=home/'models'/args['folder']
target=choice(checked_child(folder,args['name']))
if args['op']=='check':finish(dict(ok=True));raise SystemExit()
f=Path(args['staging'])
if not f.is_relative_to('/content/.stelaxis/incoming') or not regular(f) or not f.stat().st_size:raise ValueError('file')
fingerprint=sha256(f)
if args.get('expected') and fingerprint!=args['expected']:raise ValueError('sha256')
os.link(f,target)
f.unlink()
if sha256(target)!=fingerprint:raise ValueError('verification')
try:
    catalog=local('models/'+args['folder'])
    updated=target.relative_to(folder).as_posix() in catalog
except Exception:updated=False
finish(dict(ok=True,installedPath=str(target),refresh=updated))
`;
const deployNode=environmentProgram.split('meta.mkdir(exist_ok=True)')[0]!+choose+String.raw`
root=home/'custom_nodes'
target=choice(checked_child(root,args['name']))
stage=meta/'incoming'/args['uuid']
if stage.exists() or stage.resolve()!=stage:raise ValueError('stage')
checkout(stage,args['url'],'HEAD')
requirements=stage/'requirements.txt'
if requirements.is_file():
    if not regular(py):fail('仅可在受管的隔离环境中安装节点依赖')
    dependencies([requirements],[])
if target.exists():fail('目录已被占用')
stage.rename(target)
try:available=local('object_info')
except Exception:available={}
finish(dict(ok=True,installedPath=str(target),refresh=any(node in available for node in args['classes'])))
`;
export async function hotInstall(ctx:PluginContext,io:Channel,input:ComfyInstallRequest,
  target?:{folder:ModelDir;name:string},classes:string[]=[]):Promise<ComfyInstallResult>{
  const r=HotRequest.parse(input),uuid=randomUUID();
  if(r.kind==='node'){
    const url=validateHttpsRepoUrl(r.repoUrl!);
    const name=validateSafeNodeDirName(path.posix.basename(new URL(url).pathname).replace(/\.git$/,''));
    return invoke(io,'install-node',deployNode,{name,url,uuid,classes,onConflict:r.onConflict},output,600000);
  }
  const store=ctx.registry.getStorageProvider();
  const fav=r.sourceId?await store?.resolveStorageFavorite?.(r.sourceId):undefined;
  if(r.sourceId&&(!fav||r.sourceIdentity&&fav.identity!==r.sourceIdentity))throw new Error('模型源已变化');
  if(fav&&!fav.asset.filename&&['huggingface','modelscope'].includes(fav.asset.sourceType))
    throw new Error('热装请选择单个权重文件');
  const supplied=r.localPath?path.basename(r.localPath):path.posix.basename(fav?.asset.filename||fav?.asset.repoOrUrl.split('?')[0]||'');
  const leaf=target?.name??(supplied.match(/^\d+$/)?'civitai-'+supplied+'.safetensors':supplied);
  const name=relative((r.targetSubdir?relative(r.targetSubdir)+'/':'')+leaf);
  if(!/\.(safetensors|ckpt|pt|pth|bin|gguf)$/i.test(name))throw new Error('请选择模型权重');
  const folder=target?.folder??fileKinds[r.kind];
  const args={folder,name,onConflict:r.onConflict};
  const check=await invoke(io,'asset-conflict',publishHot,{...args,op:'check'},output);
  if(!check.ok)return check;
  const dir='/content/.stelaxis/incoming/'+uuid;
  let staging=dir+'/'+path.posix.basename(name),expected=r.expectedSha256;
  if(r.localPath){
    const file=r.localPath;
    if(!path.isAbsolute(file)||fs.realpathSync.native(file)!==path.resolve(file)||!fs.lstatSync(file).isFile()||
       !/\.(safetensors|ckpt|pt|pth|bin|gguf)$/i.test(file))throw new Error('不支持的本机模型路径');
    expected=expected??await digest(file,io.signal);
    if(store?.uploadLocalToSession){
      const sent=await store.uploadLocalToSession({session:io.session,localPath:file,remoteTargetPath:staging,
        signal:io.signal,expectedSha256:expected});
      if(!sent.ok||sent.sha256!==expected)throw new Error(sent.error||'模型上传校验失败');
    }else await io.provider.uploadFile(io.session,file,staging,{signal:io.signal});
  }else{
    if(!store||!fav)throw new Error('模型源插件不可用');
    expected=fav.asset.sha256;
    const transfer=await store.ensureAssetsOnSession({session:io.session,assets:[{...fav.asset,targetSubdir:''}],
      remoteTargetDir:dir,signal:io.signal});
    staging=transfer.resolvedPaths[fav.asset.role]??'';
    if(!transfer.ok||!staging.startsWith(dir+'/'))throw new Error(transfer.error||'模型下载未完成');
  }
  return invoke(io,'asset-publish',publishHot,{...args,op:'publish',staging,expected},output,1800000);
}
