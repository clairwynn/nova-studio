import path from 'node:path';
import {
  StorageFavoriteIdSchema, StorageFavoriteIdentitySchema, type PluginContext,
  type StorageFavorite, type VerifiedModelInventory,
} from '@stelaxis/plugin-sdk';
import { shQuote } from '../policy.js';
import { normalizeModelRoles } from './modelRoles.js';
import type { Stage } from './stageFiles.js';

interface Choice {storageFavorite?:unknown;storageFavoriteIdentity?:unknown}
export async function selectedFavorite(ctx:PluginContext, item:Choice) {
  const id=StorageFavoriteIdSchema.parse(item.storageFavorite);
  const identity=StorageFavoriteIdentitySchema.parse(item.storageFavoriteIdentity);
  const provider=ctx.registry.getStorageProvider();
  const source=await provider?.resolveStorageFavorite?.(id);
  if (!source||source.id!==id||source.identity!==identity||ctx.registry.getStorageProvider(provider?.id)!==provider) {
    throw new Error('收藏源已变更或不可用，请重新选择');
  }
  if (source.category!=='base_model'||!['transformer','unet','repo','lora_base'].includes(source.asset.role)) {
    throw new Error('请选择主模型权重来源');
  }
  return source;
}
export function favoriteSummary(f:StorageFavorite) {
  return { id:f.id,identity:f.identity,name:f.name,revision:f.asset.revision??'main',filename:f.asset.filename,
    sha256:f.asset.sha256?.toLowerCase(),role:f.asset.role };
}
export function matchFavorite(source:StorageFavorite,model:VerifiedModelInventory) {
  const digest=source.asset.sha256?.toLowerCase();
  if(!digest||!source.asset.filename)return undefined;
  const roots=normalizeModelRoles(model.roots);
  const primary=roots.transformer||roots.repo;
  const found=model.files.filter(f=>f.sha256===digest&&/\.safetensors$/i.test(f.relative)&&
    (f.relative===primary||f.relative.startsWith(primary+'/'))&&
    (!roots.repo||!/(?:^|\/)(?:vae|text_encoder|text_conditioner|llm_adapter|(?:t5_)?tokenizer)(?:\/|$)/i.test(f.relative)));
  if(found.length!==1)throw new Error('收藏文件摘要与本机检查的主权重不一致');
  return found[0];
}

// The fallback and the network source always resolve to the exact same bytes.
// Never replace a path which may have appeared during a failed transfer.
export const verifyCopy=String.raw`import hashlib,os,sys,tempfile
from pathlib import Path
base,src,dest=map(Path,sys.argv[1:4])
if base.is_symlink() or base.resolve()!=base or not src.is_relative_to(base) or src.resolve()!=src or not src.is_file():raise ValueError()
if src.stat().st_size!=int(sys.argv[4]) or dest.exists() or dest.is_symlink():raise ValueError()
dest.parent.mkdir(parents=True,exist_ok=True)
if dest.parent.resolve()!=dest.parent:raise ValueError()
h=hashlib.sha256()
# When the downloader staged an owned single file, publish that inode without an extra full copy.
owned = (base.name=="selected-model" and dest.is_relative_to(base.parent/"models") and src.stat().st_nlink==1)
if owned:
    before=src.stat()
    with src.open("rb") as f:
        for b in iter(lambda:f.read(4194304),b""):h.update(b)
    if h.hexdigest()!=sys.argv[5] or src.stat().st_mtime_ns!=before.st_mtime_ns:raise ValueError()
    os.link(src,dest,follow_symlinks=False)
    if dest.is_symlink() or not os.path.samestat(before,dest.stat()) or dest.stat().st_mtime_ns!=before.st_mtime_ns:
        raise ValueError()
    src.unlink()
    parent=src.parent
    while parent.is_relative_to(base):
        try:parent.rmdir()
        except OSError:break
        parent=parent.parent
    print("STELAXIS_SOURCE_VERIFIED:"+h.hexdigest())
    sys.exit(0)
fd,name=tempfile.mkstemp(dir=dest.parent)
tmp=Path(name)
try:
    with os.fdopen(fd,"wb") as out:
        with src.open("rb") as f:
            for b in iter(lambda:f.read(4194304),b""):out.write(b);h.update(b)
        out.flush()
        os.fsync(out.fileno())
    if tmp.stat().st_size!=int(sys.argv[4]) or h.hexdigest()!=sys.argv[5]:raise ValueError()
    os.link(tmp,dest)
    if base.name=="selected-model" and dest.is_relative_to(base.parent/"models"):
        src.unlink()
        parent=src.parent
        while parent.is_relative_to(base):
            try:parent.rmdir()
            except OSError:break
            parent=parent.parent
finally:tmp.unlink(missing_ok=True)
print("STELAXIS_SOURCE_VERIFIED:"+h.hexdigest())`;

export async function fromFavorite(stage:Stage,file:{sha256:string;bytes:number;target:string}) {
  const {job,ctrl,session,remote,ctx,id}=stage;
  const selected=job.favorite;
  if(!selected||selected.hash!==file.sha256||file.target!==remote.remoteRunDir+'/models/'+selected.relative)return false;
  const storage=ctx.registry.getStorageProvider(job.storageId);
  if(!storage)throw new Error('本次使用的存储插件已停用');
  const source=await selectedFavorite(ctx,{storageFavorite:selected.id,storageFavoriteIdentity:selected.identity});
  const root=remote.remoteRunDir+'/selected-model';
  const signal=ctrl.abort.signal;
  signal.throwIfAborted();
  const result=await storage.ensureAssetsOnSession({session,assets:[source.asset],remoteTargetDir:root,
    preferMirror:job.mirror&&!source.asset.requiresAuth,useRemoteCache:job.cache,signal,
    onProgress:p=>{if(!signal.aborted)ctx.events.emit({type:'storage.download.progress',runId:id,progress:{...p}});},
  });
  signal.throwIfAborted();
  if(ctx.registry.getStorageProvider()!==storage)throw new Error('存储来源已切换');
  await selectedFavorite(ctx,{storageFavorite:selected.id,storageFavoriteIdentity:selected.identity});
  const src=result.resolvedPaths[source.asset.role];
  if(result.ok&&src?.startsWith(root+'/')&&path.posix.normalize(src)===src){
    const args=[verifyCopy,root,src,file.target,String(file.bytes),file.sha256].map(shQuote).join(' ');
    const receipt=await job.target.provider.exec(session,'python3 -I -B -c '+args,{signal,timeoutMs:1800000});
    signal.throwIfAborted();
    if(receipt.ok&&receipt.exitCode===0&&receipt.stdout.trim()==='STELAXIS_SOURCE_VERIFIED:'+file.sha256)return true;
    throw new Error('收藏文件回传校验失败，未启动训练');
  }
  ctx.runs.appendLog(id,'warn','收藏下载未完成，改用同一摘要的本机副本');
  return false;
}
