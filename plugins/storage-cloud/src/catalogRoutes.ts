import { z } from 'zod';
import type { PluginContext,PluginHttpRequest } from '@stelaxis/plugin-sdk';
import { catalogTransport,CatalogError } from './catalogTransport.js';
import { lookupHub,listHub } from './hubCatalog.js';
import { searchCivitai,listCivitai } from './civitaiCatalog.js';
import { inspectFile } from './modelHeaderProbe.js';
import {withCatalogAuthorization} from './catalogProofSource.js';
import { createCatalogProofs,parseCatalogProofRequest,type CatalogProofService } from './catalogProof.js';
import type { CatalogFiles,CatalogQuery,CatalogSource } from './catalogTypes.js';
import {buildTree} from './catalogFormat.js';
import { pickTokenForSource,readStorageSettings } from './runtimeContext.js';
import { SourceValidationError,validateSafeRelPath } from './urlGuard.js';
import type { FetchLike } from './types.js';

const source=z.enum(['hf','modelscope','civitai']);
const auth=z.enum(['0','1']).optional().transform(value=>value==='1');
const query=z.object({source,repo:z.string().trim().min(1).max(200),revision:z.string().trim().min(1).max(128).optional(),auth});
const search=z.object({source,q:z.string().trim().min(1).max(160),kind:z.enum(['base','lora','vae','te']).optional(),
  limit:z.coerce.number().int().min(1).max(100).default(20),auth});

function withRequiredAuth(value:CatalogFiles):CatalogFiles{
  const files=value.files.map(file=>({...file,requiresAuth:true}));
  return {...value,requiresAuth:true,files,tree:buildTree(files)};
}

export function registerCatalogRoutes(ctx:PluginContext,fetcher?:FetchLike,
  proofs:Pick<CatalogProofService,'verifyCatalogSource'>=createCatalogProofs(ctx,fetcher)){
  const net=catalogTransport(fetcher);
  const trees=new Map<string,{until:number;tree:CatalogFiles}>();
  const lifecycle=ctx.events.on?.('settings.changed',()=>trees.clear());
  if(lifecycle)ctx.subscriptions.push(lifecycle);
  function credential(value:CatalogSource){
    const token=pickTokenForSource(value==='hf'?'huggingface':value,ctx,readStorageSettings(ctx));
    if(!token)throw new CatalogError(401,'请配置该源站的凭据');
    return token;
  }
  async function files(options:CatalogQuery,signal:AbortSignal){
    const key=JSON.stringify(options),previous=trees.get(key);
    if(previous&&previous.until>Date.now())return previous.tree;
    const {value,usedAuth}=await withCatalogAuthorization(options.source,options.auth===true,credential,
      token=>(options.source==='civitai'?listCivitai:listHub)(net,options,token,signal));
    const tree=usedAuth&&!value.requiresAuth?withRequiredAuth(value):value;
    trees.delete(key);
    trees.set(key,{until:Date.now()+30_000,tree});
    if(trees.size>8)trees.delete(trees.keys().next().value!);
    return tree;
  }
  function route(path:string,handler:(req:PluginHttpRequest)=>Promise<unknown>,method:'GET'|'POST'='GET'){
    ctx.registerRoute({method,path,async handler(req){
      try{return {body:await handler(req),...(method==='POST'?{headers:{'Cache-Control':'no-store'}}:{})};}
      catch(error){
        const status=error instanceof CatalogError?error.status:
          error instanceof z.ZodError||error instanceof SourceValidationError?400:502;
        const message=error instanceof CatalogError?error.message:
          status===400?'目录查询参数无效':'源站目录暂时不可用';
        return {status,body:{ok:false,code:'CATALOG_REQUEST_FAILED',message,error:message}};
      }
    }});
  }
  route('/catalog/verify',async req=>({ok:true,...await proofs.verifyCatalogSource(
    parseCatalogProofRequest(req.body),{signal:req.signal})}),'POST');
  route('/catalog/search',async req=>{
    const options=search.parse(req.query);
    const rows=await (options.source==='civitai'?searchCivitai:lookupHub)(
      net,options,options.auth?credential(options.source):undefined,req.signal);
    return {ok:true,models:rows};
  });
  route('/catalog/files',async req=>({ok:true,...await files(query.parse(req.query),req.signal)}));
  route('/catalog/inspect',async req=>{
    const options=query.extend({filename:z.string().trim().min(1).max(512),fileId:z.string().regex(/^[1-9][0-9]{0,11}$/).optional()}).parse(req.query);
    const filename=validateSafeRelPath(options.filename,'仓库文件名');
    const {filename:_,fileId,...location}=options;
    const tree=await files(location,req.signal);
    const selected=tree.files.find(file=>file.path===filename&&(!fileId||file.fileId===fileId));
    const header=await inspectFile(net,tree,filename,options.auth&&selected?.requiresAuth?credential(options.source):undefined,req.signal,fileId);
    return {ok:true,filename,header};
  });
}
