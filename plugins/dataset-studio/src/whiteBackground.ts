import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { checksum, mediaFile, token } from './albumPaths.js';
import { computeFileSha256 } from './dedupe.js';
import { runImageTask } from './imageWorker.js';

export { hasAlpha, readyWebp } from './imageCodecs.js';

async function syncFile(file:string){
  const handle=await fs.promises.open(file,'r+');
  try{await handle.sync();}finally{await handle.close();}
}

async function writeBackup(source:string,backup:string,expected:string){
  const existing=await fs.promises.lstat(backup).catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return undefined;throw e;});
  if(!existing){
    await fs.promises.mkdir(path.dirname(backup),{recursive:true});
    const temp=backup+'.'+randomUUID()+'.part';
    try{
      await fs.promises.copyFile(source,temp,fs.constants.COPYFILE_EXCL);
      await syncFile(temp);
      if(await computeFileSha256(temp)!==expected)throw new Error('原图在备份时变化');
      try{
        await fs.promises.link(temp,backup);
      }catch(error){
        const code=(error as NodeJS.ErrnoException).code;
        if(code==='EEXIST')return writeBackup(source,backup,expected);
        if(!['ENOTSUP','EOPNOTSUPP','EXDEV','EPERM','EINVAL','ENOSYS','EMLINK'].includes(code??''))throw error;
        // FAT/exFAT cannot hard-link. The exclusive copy protects a concurrent backup from replacement.
        await fs.promises.copyFile(temp,backup,fs.constants.COPYFILE_EXCL);
        await syncFile(backup);
      }
    }finally{await fs.promises.rm(temp,{force:true});}
  }
  if(await computeFileSha256(backup)!==expected)throw new Error('原图备份已存在且内容不同，未覆盖');
}

type Stage={key:string;backup:string;original:string;version:string;converted:string;temp:string};

export async function whiten(root:string,names:string[],guard:()=>Promise<void>){
  const keys=[...new Set(names)];
  const staged:Stage[]=[],changes:Stage[]=[];
  try{
    for(let offset=0;offset<keys.length;offset+=64){
      await guard();
      for(const key of keys.slice(offset,offset+64)){
        const file=mediaFile(root,key),version=token(file);
        const header=await runImageTask({kind:'header',file});
        if(!('alpha'in header)||!header.alpha)continue;
        if((await fs.promises.stat(file)).size>128*1024**2)throw new Error('素材超过 128 MiB');
        const original=await computeFileSha256(file);
        const image=await runImageTask({kind:'flatten',file});
        if(!('bytes'in image)||token(file)!==version)throw new Error('素材在转换时变化');
        const backup=mediaFile(root,'_原图/'+key,true);
        await writeBackup(file,backup,original);
        const converted=checksum(image.bytes);
        const temp=mediaFile(root,key+'.'+randomUUID()+'.part');
        staged.push({key,backup,original,version,converted,temp});
        await fs.promises.writeFile(temp,image.bytes,{flag:'wx'});
        await syncFile(temp);
        if(await computeFileSha256(temp)!==converted)throw new Error('白底文件写入校验失败');
      }
    }
    await guard();
    for(const op of staged){
      if(await computeFileSha256(op.backup)!==op.original)throw new Error('原图备份已变化');
      await guard();
      const file=mediaFile(root,op.key);
      if(token(file)!==op.version)throw new Error('素材已变化，未覆盖');
      fs.renameSync(op.temp,file);
      changes.push(op);
    }
    return {converted:changes.length,skipped:keys.length-changes.length};
  }catch(error){
    for(const op of changes.reverse()){
      const file=mediaFile(root,op.key);
      if(await computeFileSha256(file)===op.converted&&await computeFileSha256(op.backup)===op.original){
        await fs.promises.copyFile(op.backup,op.temp,fs.constants.COPYFILE_EXCL);
        await syncFile(op.temp);
        fs.renameSync(op.temp,file);
      }
    }
    throw error;
  }finally{
    for(const op of staged)await fs.promises.rm(op.temp,{force:true});
  }
}
