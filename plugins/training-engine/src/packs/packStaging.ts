import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {capability} from './packCapabilities.js';
import {inventoryStamp} from './packInventory.js';
import {ensureDirectory,readPackDirectory,removeScratch,verifyPackFiles,writeCheckedFiles} from './packFiles.js';
import {confirmPack,describePack,revokePack,writeReceipt,type ImportedSource,type ModelPackReview,type PackConfirmation} from './packIdentity.js';
import {PackError,rejectPath} from './packSecurity.js';

export async function stagePack(root:string,files:Map<string,Buffer>,source:ImportedSource){
  const proposed=verifyPackFiles(files);
  ensureDirectory(root,true);
  const folder=fs.mkdtempSync(path.join(root,'.pending-'));
  try{
    writeCheckedFiles(folder,files);
    writeReceipt(folder,proposed.files,source,await inventoryStamp(folder,false));
    const saved=verifyPackFiles(readPackDirectory(folder,true));
    const review=describePack(root,folder,saved,false);
    if(saved.meta.id!==proposed.meta.id||review.approved)rejectPath();
    return {folder,review:{...review,meta:{...review.meta,...capability(review.meta),trust:'pending' as const}}};
  }catch(error){removeScratch(root,folder);throw error;}
}

const lifetime=10*60_000;
type Candidate={folder:string;review:ModelPackReview;previous:ModelPackReview;until:number};

export class PackUpgrades {
  private candidates=new Map<string,Candidate>();
  private disposed=false;
  constructor(private readonly root:string,private readonly snapshot:(id:string)=>ModelPackReview){}

  private sweep(){
    for(const [id,candidate] of this.candidates){
      if(candidate.until<=Date.now())this.discard(id);
    }
  }

  async stage(id:string,load:()=>Promise<{files:Map<string,Buffer>;origin:ImportedSource}>){
    if(this.disposed)throw new PackError('PACK_DISABLED','模型包管理已关闭',409);
    this.sweep();
    const previous=this.snapshot(id);
    if(previous.meta.isBuiltin)throw new PackError('PACK_BUILTIN','内置模型包随应用更新',409);
    if(this.candidates.size>=8)throw new PackError('PACK_UPGRADE_LIMIT','请先关闭已有升级审查',409);
    const {files,origin}=await load();
    const candidate=await stagePack(this.root,files,origin);
    if(this.disposed||candidate.review.meta.id!==id||candidate.review.sha256===previous.sha256||this.candidates.size>=8){
      removeScratch(this.root,candidate.folder);
      if(this.disposed)throw new PackError('PACK_DISABLED','模型包管理已关闭',409);
      throw new PackError('PACK_UPGRADE_MISMATCH','新来源须为同一模型包并包含变化',409);
    }
    const candidateId=randomUUID();
    this.candidates.set(candidateId,{...candidate,previous,until:Date.now()+lifetime});
    return {candidateId,review:candidate.review,previous:{version:previous.meta.version,
      sha256:previous.sha256,source:previous.source,execution:previous.meta.execution}};
  }

  content(candidateId:string){
    this.sweep();
    const proposal=this.candidates.get(candidateId);
    if(!proposal)throw new PackError('PACK_UPGRADE_EXPIRED','升级审查已过期，请重新获取',409);
    const checked=verifyPackFiles(readPackDirectory(proposal.folder,true));
    const review=describePack(this.root,proposal.folder,checked,false);
    if(review.sha256!==proposal.review.sha256||review.installationId!==proposal.review.installationId)
      throw new PackError('PACK_CHANGED','暂存模型包内容已变化',409);
    return {proposal,checked,review:{...review,meta:{...review.meta,...capability(review.meta),trust:'pending' as const}}};
  }

  commit(id:string,candidateId:string,input:PackConfirmation){
    const {proposal,review}=this.content(candidateId);
    const current=this.snapshot(id);
    if(input.packId!==id||current.meta.isBuiltin||proposal.previous.meta.id!==id||
      current.installationId!==proposal.previous.installationId||current.sha256!==proposal.previous.sha256)
      throw new PackError('PACK_CHANGED','当前模型包已变化，请重新查看升级',409);
    const target=path.join(this.root,id);
    const backup=path.join(this.root,'.previous-'+randomUUID());
    confirmPack(this.root,review,input);
    try{
      fs.renameSync(target,backup);
      try{fs.renameSync(proposal.folder,target);}
      catch(error){
        if(!fs.lstatSync(target,{throwIfNoEntry:false}))fs.renameSync(backup,target);
        throw error;
      }
    }catch(error){
      revokePack(this.root,{...review,approved:true});
      throw error;
    }
    this.candidates.delete(candidateId);
    try{revokePack(this.root,current);}catch{/* Ignore cleanup failure for superseded approval. */}
    return {review:{...review,meta:{...review.meta,trust:'approved' as const},approved:true},previousPath:backup};
  }

  discard(candidateId:string):boolean{
    const active=this.candidates.get(candidateId);
    if(!active)return false;
    removeScratch(this.root,active.folder);
    this.candidates.delete(candidateId);
    return true;
  }
  dispose():void{
    this.disposed=true;
    for(const id of this.candidates.keys())this.discard(id);
  }
}
