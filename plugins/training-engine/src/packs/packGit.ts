import {lookup} from 'node:dns/promises';
import {get} from 'node:https';
import {z} from 'zod';
import {safeSource} from '../config/fields.js';
import {isPackSourceFile} from './packCapabilities.js';
import {MAX_PACK_BYTES,MAX_PACK_ENTRIES,PackError,PortablePaths,rejectSize,verifiedGitUrl,verifyGitRef} from './packSecurity.js';

export interface GitArchiveAdapter {
  readArchive(url:string,ref?:string):Promise<{archive:Buffer;revision:string}>;
  readFiles?(url:string,ref?:string):Promise<{files:Map<string,Buffer>;revision:string}>;
  latestRef(url:string,ref?:string):Promise<string|null>;
}

export const revisionSchema=z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i).transform(value=>value.toLowerCase());
export function gitFailure(){return new PackError('PACK_GIT_READ_FAILED','未能读取指定公开仓库的版本或归档',502);}
type Reader=(url:URL,maximum:number)=>Promise<Buffer>;

function responseError(status:number|undefined){
  if(status===401||status===403)return new PackError('PACK_GIT_AUTH','仓库需要授权或禁止公开访问',status);
  if(status===404)return new PackError('PACK_GIT_NOT_FOUND','未找到仓库、版本或归档',404);
  if(status===429)return new PackError('PACK_GIT_RATE_LIMIT','仓库服务请求频率受限',429);
  return gitFailure();
}
const timeout=()=>new PackError('PACK_GIT_TIMEOUT','读取仓库超时',504);

function publicUrl(url:URL){
  return url.protocol==='https:'&&!url.port&&!url.username&&!url.password&&safeSource(url.href)&&!url.hash;
}

async function readPublic(url:URL,maximum:number,remaining=4,deadline=AbortSignal.timeout(30_000)):Promise<Buffer>{
  if(!publicUrl(url)||!remaining)throw gitFailure();
  if(deadline.aborted)throw timeout();
  const addresses=await lookup(url.hostname,{all:true}).catch(()=>[]);
  const selected=addresses[0];
  if(!selected||addresses.some(({address,family})=>!safeSource('https://'+(family===6?'['+address+']':address))))throw gitFailure();
  return new Promise<Buffer>((resolve,reject)=>{
    const request=get(url,{agent:false,signal:deadline,family:selected.family,
      lookup:(_host,_options,done)=>done(null,selected.address,selected.family),
      headers:{'user-agent':'Stelaxis/3.1','accept-encoding':'identity'}},response=>{
      const status=response.statusCode,mime=String(response.headers['content-type']??'').toLowerCase();
      if(status&&[301,302,303,307,308].includes(status)&&response.headers.location){
        response.destroy();
        let next:URL;
        try{next=new URL(response.headers.location,url);}catch{reject(gitFailure());return;}
        const hfContent=url.hostname==='huggingface.co'&&
          ['cdn-lfs.huggingface.co','cdn-lfs-us-1.hf.co','cas-bridge.xethub.hf.co'].includes(next.hostname);
        if((next.origin!==url.origin&&!hfContent)||!publicUrl(next)){reject(gitFailure());return;}
        resolve(readPublic(next,maximum,remaining-1,deadline));return;
      }
      if(status!==200||/text\/html|application\/xhtml\+xml/.test(mime)||Number(response.headers['content-length'])>maximum){
        response.destroy();
        reject(status===200&&Number(response.headers['content-length'])>maximum?
          new PackError('PACK_SIZE_LIMIT','仓库返回的数据超出允许大小',413):responseError(status));
        return;
      }
      let total=0;
      const chunks:Buffer[]=[];
      response.on('error',()=>reject(deadline.aborted?timeout():gitFailure()));
      response.on('data',(chunk:Buffer)=>{
        total+=chunk.length;
        if(total>maximum){response.destroy();reject(new PackError('PACK_SIZE_LIMIT','仓库数据超出允许大小',413));return;}
        chunks.push(chunk);
      });
      response.on('end',()=>response.complete?resolve(Buffer.concat(chunks,total)):reject(gitFailure()));
    });
    request.on('error',()=>reject(deadline.aborted?timeout():gitFailure()));
  });
}

type Hosted={commit:URL;archive:(sha:string)=>URL};
function endpoints(origin:URL,ref:string):Hosted[]{
  const repo=origin.pathname.slice(1),label=encodeURIComponent(ref);
  const github=(prefix:string)=>({commit:new URL(prefix+'/repos/'+repo+'/commits/'+label),
    archive:(sha:string)=>new URL(prefix+'/repos/'+repo+'/zipball/'+sha)});
  const gitlab=()=>{
    const base=origin.origin+'/api/v4/projects/'+encodeURIComponent(repo)+'/repository/';
    return {commit:new URL(base+'commits/'+label),archive:(sha:string)=>new URL(base+'archive.zip?sha='+sha)};
  };
  if(origin.hostname==='github.com'&&repo.split('/').length===2)return [{
    ...github('https://api.github.com'),archive:sha=>new URL('https://codeload.github.com/'+repo+'/zip/'+sha),
  }];
  if(origin.hostname==='gitlab.com')return [gitlab()];
  return [gitlab(),github(origin.origin+'/api/v3'),{
    commit:new URL(origin.origin+'/api/v1/repos/'+repo+'/commits?limit=1&sha='+label),
    archive:sha=>new URL(origin.origin+'/api/v1/repos/'+repo+'/archive/'+sha+'.zip'),
  }];
}

const commitMeta=z.object({sha:revisionSchema.optional(),id:revisionSchema.optional()});
function parseCommit(bytes:Buffer){
  if(bytes.length>1024*1024)rejectSize();
  const doc:unknown=JSON.parse(bytes.toString('utf8'));
  const entry=commitMeta.parse(Array.isArray(doc)?doc[0]:doc);
  return revisionSchema.parse(entry.sha??entry.id);
}

async function hostedVersion(read:Reader,origin:URL,ref:string){
  for(const target of endpoints(origin,ref)){
    try{return {target,revision:parseCommit(await read(target.commit,1024*1024))};}
    catch(error){
      if(!(error instanceof PackError)||error.statusCode!==404)throw error;
    }
  }
  throw responseError(404);
}

const hfTree=z.array(z.object({type:z.enum(['file','directory']),path:z.string().max(512),size:z.number().int().safe().nonnegative().optional(),
  lfs:z.object({size:z.number().int().safe().nonnegative()}).optional()})).max(MAX_PACK_ENTRIES);
async function hubFiles(read:Reader,repo:URL,revision:string){
  const source=await read(new URL('/api/models'+repo.pathname+'/tree/'+revision+'?recursive=true',repo),2*1024**2);
  const entries=hfTree.parse(JSON.parse(source.toString('utf8')));
  const checked=new PortablePaths(),files=new Map<string,Buffer>();
  let total=0;
  for(const entry of entries){
    if(['.gitattributes','.gitignore'].includes(entry.path))continue;
    const size=entry.lfs?.size??entry.size??0;
    checked.add(entry.path,entry.type==='directory',size);
    if(entry.type==='directory')continue;
    if(!isPackSourceFile(entry.path))throw new PackError('PACK_FILE_TYPE','仓库含不支持的模型包文件类型');
    const file=entry.path.split('/').map(encodeURIComponent).join('/');
    const body=await read(new URL(repo.pathname+'/resolve/'+revision+'/'+file,repo),MAX_PACK_BYTES-total);
    total+=body.length;
    if(total>MAX_PACK_BYTES)rejectSize();
    if(entry.size!==undefined&&body.length!==size)throw gitFailure();
    files.set(entry.path,body);
  }
  return files;
}

export function packCommitUrl(source:string,revision:string){
  const url=new URL(verifiedGitUrl(source));
  return url.href+(url.hostname==='gitlab.com'? '/-/commit/':'/commit/')+revisionSchema.parse(revision);
}

export function createPublicGitAdapter(read:Reader=readPublic):GitArchiveAdapter {
  function locator(raw:string,ref='HEAD'){
    const url=new URL(verifiedGitUrl(raw));
    if(!verifyGitRef(ref))throw gitFailure();
    return {url,ref};
  }
  async function resolve(raw:string,ref?:string){
    const where=locator(raw,ref);
    if(where.url.hostname==='huggingface.co'){
      const route='/api/models'+where.url.pathname+(where.ref==='HEAD'?'':'/revision/'+encodeURIComponent(where.ref));
      const revision=parseCommit(await read(new URL(route,where.url),1024*1024));
      return {url:where.url,revision,target:undefined};
    }
    return {...await hostedVersion(read,where.url,where.ref),url:where.url};
  }
  return {
    async latestRef(url,ref){return (await resolve(url,ref)).revision;},
    async readArchive(url,ref){
      const location=await resolve(url,ref);
      if(!location.target)throw new PackError('PACK_GIT_HOST','此仓库提供文件目录接口',422);
      return {archive:await read(location.target.archive(location.revision),MAX_PACK_BYTES),revision:location.revision};
    },
    async readFiles(url,ref){
      const location=await resolve(url,ref);
      if(location.target)throw new PackError('PACK_GIT_HOST','此仓库提供归档接口',422);
      return {files:await hubFiles(read,location.url,location.revision),revision:location.revision};
    },
  };
}
