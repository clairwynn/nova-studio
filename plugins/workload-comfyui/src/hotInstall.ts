import {verifyCloudAsset} from './assetPreflight.js';
import {isShardIndex} from './catalogContract.js';
import {indexModels,localRootAsync} from './workflowInspection.js';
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
  localModelId:sha.optional(),preferMirror:z.boolean().optional(),useRemoteCache:z.boolean().optional(),
  localPath:z.string().min(1).max(1900).optional(),sourceId:z.string().min(1).max(128).optional(),
  sourceIdentity:sha.optional(),expectedSha256:sha.optional(),targetSubdir:z.string().min(1).max(380).optional(),
  repoUrl:z.string().trim().min(1).max(512).optional(),
}).strict().superRefine((r,ctx)=>{
  if([r.localPath,r.localModelId,r.sourceId,r.repoUrl].filter(Boolean).length!==1||(r.kind==='node')!==!!r.repoUrl)
    ctx.addIssue({code:'custom',message:'请选择唯一的文件、模型源或节点仓库'});
});
const output=z.object({ok:z.boolean(),installedPath:z.string().optional(),conflict:z.boolean().optional(),
  error:z.string().optional(),refresh:z.boolean().optional()});
const choose=String.raw`
def checked_child(root,name):
    if not name or Path(name).is_absolute() or any(not p or p.startswith('.') for p in name.split('/')):raise ValueError('path')
    target=root/name
    if target.parent.resolve()!=target.parent or not target.is_relative_to(root):raise ValueError('link')
    target.parent.mkdir(parents=True,exist_ok=True)
    return target
def choice(target):
    if not os.path.lexists(target):return target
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
if not f.is_relative_to('/content/.stelaxis/incoming') or not f.is_file() or f.resolve()!=f or not f.stat().st_size:raise ValueError('file')
def hash_file(path):
    h=hashlib.sha256()
    with path.open('rb') as fd:
        for block in iter(lambda:fd.read(1024**2),b''):h.update(block)
    return h.hexdigest()
fingerprint=hash_file(f)
if args.get('expected') and fingerprint!=args['expected']:raise ValueError('sha256')
if f.stat().st_nlink==1:
    os.link(f,target)
    f.unlink()
else:
    tmp=target.parent/('.stelaxis-copy-'+args['uuid'])
    try:
        with tmp.open('xb') as fd, f.open('rb') as src:shutil.copyfileobj(src,fd,1024**2)
        if hash_file(tmp)!=fingerprint:raise ValueError('copy changed')
        os.link(tmp,target)
    finally:
        if tmp.exists():tmp.unlink()
if hash_file(target)!=fingerprint:
    target.unlink();raise ValueError('verification')
try:
    catalog=local('models/'+args['folder'])
    updated=target.relative_to(folder).as_posix() in catalog
except Exception:updated=False
finish(dict(ok=True,installedPath=str(target),refresh=updated))
`;
export const publishRepo=commonPython+choose+String.raw`
root=home/'models'/args['folder']
target=choice(checked_child(root,args['name']))
stage=Path(args['staging'])
owned=Path('/content/.stelaxis/incoming')/args['uuid']
if not stage.is_relative_to(owned) or stage.resolve()!=stage or not stage.is_dir():raise ValueError('staging')
weights={}
indices={}
for f in stage.rglob('*'):
    if f.is_symlink() or not f.is_file() or f.resolve()!=f or not f.stat().st_size:continue
    name=f.relative_to(stage).as_posix()
    if any(part.startswith('.') for part in name.split('/')):continue
    if f.suffix.lower() in {'.safetensors','.ckpt','.pt','.pth','.bin','.gguf'}:weights[name]=f
    elif name.lower().endswith('.safetensors.index.json'):
        if f.stat().st_size>16*1024**2:raise ValueError('index')
        indices[name]=f
if not weights:raise ValueError('no verified weights')
for name,f in indices.items():
    mapping=json.loads(f.read_text(encoding='utf-8')).get('weight_map')
    if not isinstance(mapping,dict) or not mapping:raise ValueError('index')
    for shard in mapping.values():
        if not isinstance(shard,str) or (Path(name).parent/shard).as_posix() not in weights:raise ValueError('missing shard')
target.mkdir()
try:
    for name,f in {**weights,**indices}.items():
        published=checked_child(target,name)
        with published.open('xb') as dst, f.open('rb') as src:shutil.copyfileobj(src,dst,1024**2)
except BaseException:
    shutil.rmtree(target)
    raise
finish(dict(ok=True,installedPath=str(target),refresh=False))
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
if os.path.lexists(target):fail('目录已被占用')
stage.rename(target)
try:available=local('object_info')
except Exception:available={}
finish(dict(ok=True,installedPath=str(target),refresh=any(node in available for node in args['classes'])))
`;
export type HotInstallSelection=ComfyInstallRequest&Pick<z.input<typeof HotRequest>,'localModelId'|'preferMirror'|'useRemoteCache'>;

export async function hotInstall(ctx:PluginContext,io:Channel,input:HotInstallSelection,
  target?:{folder:ModelDir;name:string},classes:string[]=[],rootPath?:string):Promise<ComfyInstallResult>{
  const r=HotRequest.parse(input),uuid=randomUUID();
  if(r.kind==='node'){
    const url=validateHttpsRepoUrl(r.repoUrl!);
    const name=validateSafeNodeDirName(path.posix.basename(new URL(url).pathname).replace(/\.git$/,''));
    return invoke(io,'install-node',deployNode,{name,url,uuid,classes,onConflict:r.onConflict},output,600000);
  }
  const store=ctx.registry.getStorageProvider();
  const fav=r.sourceId?await store?.resolveStorageFavorite?.(r.sourceId):undefined;
  if(r.sourceId&&(!fav||r.sourceIdentity&&fav.identity!==r.sourceIdentity))throw new Error('模型源已变化');
  const index=fav?.asset.filename && isShardIndex(fav.asset.filename) ? fav.asset.filename : undefined;
  const directory=Boolean(index||fav&&!fav.asset.filename&&['huggingface','modelscope'].includes(fav.asset.sourceType));
  const picked=r.localModelId?(await indexModels(rootPath??await localRootAsync(ctx),false,io.signal)).get(r.localModelId):undefined;
  if(r.localModelId&&!picked)throw new Error('本机模型已变化，请刷新');
  const local=picked?.path??r.localPath;
  const supplied=local?path.basename(local):path.posix.basename(fav?.asset.filename||fav?.asset.repoOrUrl.split('?')[0]||'');
  const leaf=target?.name??(index ? supplied.slice(0, -'.safetensors.index.json'.length) :
    /^\d+$/.test(supplied) ? 'civitai-'+supplied+'.safetensors' : supplied);
  const name=relative((r.targetSubdir?relative(r.targetSubdir)+'/':'')+leaf);
  if(!directory&&!/\.(safetensors|ckpt|pt|pth|bin|gguf)$/i.test(name))throw new Error('请选择模型权重');
  const folder=target?.folder??picked?.item.folder??fileKinds[r.kind];
  const args={folder,name,onConflict:r.onConflict};
  const check=await invoke(io,'asset-conflict',publishHot,{...args,op:'check'},output);
  if(!check.ok)return check;
  const checked=fav?await verifyCloudAsset(store,fav.asset,{preferMirror:r.preferMirror,signal:io.signal}):undefined;
  const dir='/content/.stelaxis/incoming/'+uuid;
  let staging=dir+'/'+path.posix.basename(name),expected=r.expectedSha256;
  if(local){
    const file=local;
    if(!path.isAbsolute(file)||!/\.(safetensors|ckpt|pt|pth|bin|gguf)$/i.test(file))throw new Error('不支持的本机模型路径');
    const [realLocal,localStat]=await Promise.all([fs.promises.realpath(file),fs.promises.lstat(file)]);
    if(realLocal!==path.resolve(file)||!localStat.isFile())throw new Error('不支持的本机模型路径');
    expected=expected??await digest(file,io.signal);
    if(store?.uploadLocalToSession){
      const sent=await store.uploadLocalToSession({session:io.session,localPath:file,remoteTargetPath:staging,
        signal:io.signal,expectedSha256:expected});
      if(!sent.ok||sent.sha256!==expected)throw new Error(sent.error||'模型上传校验失败');
    }else await io.provider.uploadFile(io.session,file,staging,{signal:io.signal});
  }else{
    if(!store||!fav||!checked)throw new Error('模型源插件不可用');
    expected=checked.asset.sha256??fav.asset.sha256;
    const assets=(checked.files??[checked.asset]).map(asset=>({...asset,targetSubdir:''}));
    const transfer=await store.ensureAssetsOnSession({session:io.session,assets,
      remoteTargetDir:dir,preferMirror:r.preferMirror,useRemoteCache:r.useRemoteCache,signal:io.signal});
    staging=index ? path.posix.join(dir,path.posix.dirname(index)) : transfer.resolvedPaths[fav.asset.role]??'';
    if(!transfer.ok||!(staging.startsWith(dir+'/')||directory&&staging===dir))throw new Error(transfer.error||'模型下载未完成');
    if(directory)return invoke(io,'asset-publish-repo',publishRepo,{...args,staging,uuid},output,1800000);
  }
  return invoke(io,'asset-publish',publishHot,{...args,op:'publish',staging,expected,uuid},output,1800000);
}
