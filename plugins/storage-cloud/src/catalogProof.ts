import {z} from 'zod';
import {ModelAssetSourceSchema, type PluginContext} from '@stelaxis/plugin-sdk';
import {catalogTransport,CatalogError} from './catalogTransport.js';
import {createCatalogReviewOps} from './catalogReview.js';
import {checkPublicPayload,isDeployable,isIndex,isWeights,proveSafetensors,readShardIndex,readSmallFile} from './catalogProofFiles.js';
import {exactPath,openCatalogProof} from './catalogProofSource.js';
import {pickTokenForSource,readStorageSettings} from './runtimeContext.js';
import type {CatalogSource,CatalogFile} from './catalogTypes.js';
import type {CatalogProofRequest,CatalogProofOptions,CatalogSourceProof,CatalogFileProof,CatalogShardIndexProof} from './catalogProofTypes.js';
import type {FetchLike} from './types.js';

const filename=z.string().min(1).max(512);
const revision=z.string().min(1).max(128);
const location=z.union([
  z.object({source:z.enum(['hf','modelscope','civitai']),repo:z.string().min(1).max(200),revision,
    filename:filename.optional(),fileId:z.string().regex(/^[1-9][0-9]{0,11}$/).optional(),requiresAuth:z.boolean().optional()}).strict(),
  ModelAssetSourceSchema.extend({repoOrUrl:z.string().min(1).max(2048),revision,filename:filename.optional(),
    targetSubdir:z.string().max(512).default('')}).strict(),
]);
const base=z.object({location,role:ModelAssetSourceSchema.shape.role.optional(),expectedRevision:revision.optional(),
  expectedCommit:z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i).optional(),
  expectedSnapshotSha256:z.string().regex(/^[a-f0-9]{64}$/i).optional()});
const proofSchema=z.discriminatedUnion('kind',[
  base.extend({kind:z.literal('file')}).strict(),
  base.extend({kind:z.literal('json')}).strict(),
  base.extend({kind:z.literal('directory'),directory:z.string().max(512),include:z.array(filename).min(1).max(512).optional()}).strict(),
]);

export const parseCatalogProofRequest=(value:unknown):CatalogProofRequest=>proofSchema.parse(value);

type Opened=Awaited<ReturnType<typeof openCatalogProof>>;
type Transport=ReturnType<typeof catalogTransport>;

function selectDirectory(scope:Opened,request:Extract<CatalogProofRequest,{kind:'directory'}>){
  if(scope.filename)throw new CatalogError(400,'目录证明需要仓库和目录位置');
  const prefix=request.directory?exactPath(request.directory)+'/':'';
  const belongs=(file:CatalogFile)=>file.path.startsWith(prefix)&&isDeployable(file.path);
  if(!request.include)return scope.tree.files.filter(belongs);
  const keys=new Set<string>();
  return request.include.map(name=>{
    const full=exactPath(prefix+exactPath(name)),key=full.toLowerCase();
    if(!isDeployable(full)||keys.has(key))throw new CatalogError(400,'目录选择含不支持或重复的成员');
    keys.add(key);
    return scope.locate(full);
  });
}

async function collectFiles(net:Transport,scope:Opened,selected:CatalogFile[],signal?:AbortSignal){
  const files=new Map<string,CatalogFileProof>();
  const indexes:CatalogSourceProof['indexes']=[];
  let tens=0;
  function add(file:CatalogFile,proof:CatalogFileProof){
    if(files.size>=512)throw new CatalogError(422,'验证目录超过 512 个文件，请选择具体组件');
    tens+=proof.safetensors?.tensors.length??0;
    if(tens>160_000)throw new CatalogError(422,'张量总数超出单次校验范围');
    files.set(file.path,proof);
    return proof;
  }
  const weight=async (file:CatalogFile)=>{
    const existing=files.get(file.path);
    if(existing)return existing;
    return add(file,await proveSafetensors(net,scope,file,signal));
  };
  for(const file of selected.filter(item=>isIndex(item.path))){
    signal?.throwIfAborted();
    const index=await readShardIndex(net,scope,file,signal);
    add(file,index.proof);
    for(const member of index.members){
      const proof=await weight(member.file);
      const expected=index.shards.get(member.file.path);
      const actual=proof.safetensors?.tensors;
      if(!expected||!actual||actual.length!==expected.size||actual.some(tensor=>!expected.has(tensor.name)))
        throw new CatalogError(409,'索引张量与实际分片结构不一致');
    }
    indexes.push({filename:file.path,shards:index.members.map(member=>member.file.path)});
  }
  for(const file of selected){
    signal?.throwIfAborted();
    if(files.has(file.path))continue;
    if(isWeights(file.path)){
      if(/-\d+-of-\d+\.safetensors$/i.test(file.path))
        throw new CatalogError(422,'请选择该文件所属的分片索引');
      await weight(file);
    }else add(file,(await readSmallFile(net,scope,file,signal)).proof);
  }
  return {proofs:[...files.values()].sort((a,b)=>a.filename.localeCompare(b.filename)),indexes};
}

function publicJson(json:Record<string,unknown>){
  function inspect(value:unknown,depth:number){
    if(depth>32)throw new CatalogError(422,'配置 JSON 嵌套超过校验范围');
    if(value===null||typeof value!=='object')return;
    for(const [key,member] of Object.entries(value)){
      if(key==='__proto__'||key==='constructor'||key==='prototype')
        throw new CatalogError(422,'配置 JSON 包含不支持的属性名');
      inspect(member,depth+1);
    }
  }
  inspect(json,0);
  return json;
}

export function createCatalogProofs(ctx:PluginContext,fetcher?:FetchLike){
  const net=catalogTransport(fetcher);
  function credential(source:CatalogSource){
    const token=pickTokenForSource(source==='hf'?'huggingface':source,ctx,readStorageSettings(ctx));
    if(!token)throw new CatalogError(401,'请配置所选官方源站的凭据');
    return token;
  }
  const secrets=()=>{const settings=readStorageSettings(ctx);return [settings.modelscopeToken,settings.civitaiToken,
    ctx.settings.getCore<string>('hfToken','')];};
  async function verifyCatalogSource(request:CatalogProofRequest,options:CatalogProofOptions={}):Promise<CatalogSourceProof>{
    const parsed=proofSchema.parse(request),{signal}=options;
    const scope=await openCatalogProof(net,parsed,credential,signal);
    const root={source:scope.tree.source,repo:scope.repo,revision:scope.revision,commit:scope.tree.commit,snapshotSha256:scope.snapshotSha256};
    if(parsed.kind==='json'){
      if(!scope.filename||!isDeployable(scope.filename)||!/\.json$/i.test(scope.filename))
        throw new CatalogError(422,'请选择已支持的同版本 JSON 配置或索引');
      const file=scope.locate(scope.filename);
      const small=await readSmallFile(net,scope,file,signal);
      if(!small.json)throw new CatalogError(422,'源站未返回有效的配置 JSON');
      await scope.confirm();
      const result={...root,files:[small.proof],indexes:[],json:publicJson(small.json)};
      checkPublicPayload(result,secrets());
      signal?.throwIfAborted();
      return result;
    }
    const selection=parsed.kind==='directory'?selectDirectory(scope,parsed):scope.filename?[scope.locate(scope.filename)]:[];
    if(!selection.length||selection.length>512||selection.some(file=>!isDeployable(exactPath(file.path))))
      throw new CatalogError(422,'没有可验证的成员，或目录文件数量、格式超出支持范围');
    const result=await collectFiles(net,scope,selection,signal);
    await scope.confirm();
    const proof={...root,files:result.proofs,indexes:result.indexes};
    checkPublicPayload(proof,secrets());
    signal?.throwIfAborted();
    return proof;
  }
  async function inspectCatalogShardIndex(asset:import('@stelaxis/plugin-sdk').ModelAssetSource,
    options:CatalogProofOptions={}):Promise<CatalogShardIndexProof>{
    if(asset.sourceType!=='huggingface'&&asset.sourceType!=='modelscope')
      throw new CatalogError(422,'该源站不支持仓库分片索引');
    const {signal}=options,args=proofSchema.parse({kind:'file',location:asset});
    const scope=await openCatalogProof(net,args,credential,signal);
    if(!scope.filename||!isIndex(scope.filename))throw new CatalogError(422,'请选择 safetensors 分片索引');
    const file=scope.locate(scope.filename);
    const result=await readShardIndex(net,scope,file,signal);
    await scope.confirm();
    const value={revision:scope.revision,indexSha256:result.proof.sha256,indexBytes:result.proof.bytes,
      shards:result.members.map(({proof})=>({filename:proof.filename,approxBytes:proof.bytes,
        sha256:proof.sha256,requiresAuth:proof.asset.requiresAuth}))};
    checkPublicPayload(value,secrets());
    signal?.throwIfAborted();
    return value;
  }
  return {verifyCatalogSource,inspectCatalogShardIndex,...createCatalogReviewOps(net,credential,secrets)};
}

export type CatalogProofService=ReturnType<typeof createCatalogProofs>;
