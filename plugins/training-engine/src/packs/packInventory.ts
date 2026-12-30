import fs from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import type {ModelPackMeta} from '@stelaxis/plugin-sdk';
import {parsePackManifest} from './manifest.js';
import {ensureDirectory,readPlainFile} from './packFiles.js';
import {readInstalledReceipt,receiptIsApproved,verifiedPackReceipt,type ImportedSource} from './packIdentity.js';
import {capability,isPackSourceFile} from './packCapabilities.js';
import {MAX_MANIFEST_BYTES,ORIGIN,PackError,PackIdSchema,PortablePaths,rejectPath,sha256} from './packSecurity.js';

export interface DamagedPack { id:string; path:string; code:string; message:string; fingerprint:string; removable:boolean }
export interface PackCatalog { packs:ModelPackMeta[]; damagedPacks:DamagedPack[] }

export function damagedFingerprint(folder:string):string {
  const stat=fs.lstatSync(folder,{bigint:true});
  return sha256([stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':'));
}

async function inventoryFiles(root:string,installed=true) {
  const names=new PortablePaths(),entries:string[][]=[];
  const walk=async(relative:string)=>{
    const folder=path.join(root,relative);
    const before=await fs.promises.lstat(folder,{bigint:true});
    if(!before.isDirectory()||before.isSymbolicLink())rejectPath();
    for(const name of (await fs.promises.readdir(folder)).sort()){
      if(!relative&&installed&&name===ORIGIN)continue;
      const key=relative?relative+'/'+name:name;
      const target=path.join(folder,name),stat=await fs.promises.lstat(target,{bigint:true});
      if(stat.isSymbolicLink())rejectPath();
      if(stat.isDirectory()){
        names.add(key,true,0);
        await walk(key);
        continue;
      }
      names.add(key,false,Number(stat.size));
      if(!stat.isFile()||stat.nlink!==1n||!isPackSourceFile(key))rejectPath();
      entries.push([key,stat.dev.toString(),stat.ino.toString(),stat.size.toString(),stat.mtimeNs.toString(),stat.ctimeNs.toString()]);
    }
    const next=await fs.promises.lstat(folder,{bigint:true});
    if(next.dev!==before.dev||next.ino!==before.ino||next.mtimeNs!==before.mtimeNs)rejectPath();
  };
  await walk('');
  return {stamp:sha256(JSON.stringify(entries)),entries};
}

export async function inventoryStamp(root:string,installed=true){
  return (await inventoryFiles(root,installed)).stamp;
}

async function verifyLegacy(root:string,entries:string[][]){
  const files=[];
  for(const row of entries){
    const [name,device,inode,size,mtime,ctime]=row;
    const file=path.join(root,name!);
    const fd=await fs.promises.open(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
    const same=(stat:fs.BigIntStats)=>stat.isFile()&&stat.nlink===1n&&stat.dev.toString()===device&&
      stat.ino.toString()===inode&&stat.size.toString()===size&&stat.mtimeNs.toString()===mtime&&stat.ctimeNs.toString()===ctime;
    try{
      if(!same(await fd.stat({bigint:true})))rejectPath();
      const hash=createHash('sha256');
      const buffer=Buffer.allocUnsafe(64*1024),limit=Number(size);
      for(let position=0;position<limit;){
        const {bytesRead}=await fd.read(buffer,0,Math.min(buffer.length,limit-position),position);
        if(!bytesRead)rejectPath();
        hash.update(buffer.subarray(0,bytesRead));position+=bytesRead;
      }
      if(!same(await fs.promises.lstat(file,{bigint:true})))rejectPath();
      files.push({path:name!,size:limit,sha256:hash.digest('hex')});
    }finally{await fd.close();}
  }
  return verifiedPackReceipt(root,files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0));
}

export class PackInventory {
  private legacy=new Map<string,{stamp:string;sha256:string}>();
  private origins=new Map<string,ImportedSource>();

  source(id:string){return this.origins.get(id);}

  async list(builtinRoot:string,userRoot:string,builtins:ReadonlySet<string>):Promise<PackCatalog> {
    const response:PackCatalog={packs:[],damagedPacks:[]};
    const origins=new Map<string,ImportedSource>();
    for(const [root,builtin] of [[builtinRoot,true],[userRoot,false]] as const){
      if(!fs.lstatSync(root,{throwIfNoEntry:false}))continue;
      ensureDirectory(root);
      const levels=(await fs.promises.readdir(root,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name));
      for(const item of levels){
        const id=item.name,folder=path.join(root,id);
        if(!PackIdSchema.safeParse(id).success||builtin&&!builtins.has(id))continue;
        try{
          if(!item.isDirectory()||item.isSymbolicLink()||!builtin&&builtins.has(id))rejectPath();
          ensureDirectory(folder);
          const meta=parsePackManifest(readPlainFile(path.join(folder,'pack.json'),MAX_MANIFEST_BYTES));
          if(meta.id!==id||builtin&&meta.family!==id)
            throw new PackError('PACK_ID_MISMATCH','模型包目录标识与清单不一致');
          if(builtin){
            response.packs.push({...meta,...capability(meta),isBuiltin:true,trust:'builtin'});
            continue;
          }
          const receipt=readInstalledReceipt(folder),{stamp,entries}=await inventoryFiles(folder);
          if(receipt.inventoryStamp&&receipt.inventoryStamp!==stamp)
            throw new PackError('PACK_INTEGRITY','已安装文件发生变化，需要重新导入',409);
          if(!receipt.inventoryStamp){
            const old=this.legacy.get(id);
            if(old?.stamp!==stamp||old?.sha256!==receipt.sha256){
              const verified=await verifyLegacy(folder,entries);
              this.legacy.set(id,{stamp,sha256:verified.sha256});
              if(this.legacy.size>64)this.legacy.delete(this.legacy.keys().next().value!);
            }
          }
          const approved=receiptIsApproved(userRoot,id,receipt);
          origins.set(id,receipt.source);
          response.packs.push({...meta,...capability(meta),isBuiltin:false,trust:approved?'approved':'pending'});
        }catch(error){
          const failure=error instanceof PackError?error:new PackError('PACK_IO_ERROR','模型包文件无法读取',422);
          let fingerprint='';
          try{fingerprint=damagedFingerprint(folder);}catch{/* The file may have disappeared. */}
          response.damagedPacks.push({id,path:folder,code:failure.code,message:failure.message,fingerprint,
            removable:!builtin&&!builtins.has(id)&&item.isDirectory()&&!item.isSymbolicLink()&&Boolean(fingerprint)});
        }
      }
    }
    this.origins=origins;
    return response;
  }
}
