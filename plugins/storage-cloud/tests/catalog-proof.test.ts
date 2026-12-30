import {createHash} from 'node:crypto';
import {describe,expect,it} from 'vitest';
import type {ModelAssetSource,PluginContext,PluginRouteDefinition} from '@stelaxis/plugin-sdk';
import {createCatalogProofs} from '../src/catalogProof.js';
import {registerCatalogRoutes} from '../src/catalogRoutes.js';
import type {FetchLike} from '../src/types.js';

const repo='Example/Fixture',commit='c'.repeat(40),changed='d'.repeat(40);
const index='transformer/model.safetensors.index.json',part='transformer/model-00001-of-00001.safetensors';
const config='transformer/config.json',credential='synthetic-unit-authorization';
const sha=(raw:Buffer)=>createHash('sha256').update(raw).digest('hex');
const body=(data:unknown)=>Buffer.from(JSON.stringify(data));
const json=(data:unknown)=>new Response(body(data));
const asFile=(path:string,raw:Buffer)=>({path,lfs:{size:raw.length,oid:sha(raw)},type:'file'});
const modelAsset:ModelAssetSource={sourceType:'huggingface',role:'transformer',repoOrUrl:repo,
  revision:'main',filename:index,targetSubdir:'',requiresAuth:false};

function context(){
  const routes=new Map<string,PluginRouteDefinition>();
  const ctx={events:{},subscriptions:[],registerRoute:(route:PluginRouteDefinition)=>routes.set(route.path,route),
    settings:{get:(_:string,fallback:unknown)=>fallback,
      getCore:(key:string,fallback:unknown)=>key==='hfToken'?credential:fallback}} as unknown as PluginContext;
  return {ctx,routes};
}

function tensor(name='diffusion.layers.0.q.weight',count=2){
  const header=body({[name]:{dtype:'BF16',shape:[count],data_offsets:[0,4]}}),prefix=Buffer.alloc(8);
  prefix.writeBigUInt64LE(BigInt(header.length));
  return Buffer.concat([prefix,header,Buffer.alloc(4)]);
}
function ranged(bytes:Buffer,headers:Headers){
  const value=headers.get('range');
  if(!value)return new Response(Uint8Array.from(bytes));
  const end=Number(value.split('-')[1]);
  return new Response(Uint8Array.from(bytes.subarray(0,end+1)),{status:206,
    headers:{'content-range':'bytes 0-'+end+'/'+bytes.length,etag:'"fixed-fixture"'}});
}

type Behavior={meta?:string;redirectCommit?:string;gated?:boolean;noHash?:boolean;target?:string;shape?:number;name?:string;
  config?:Buffer};
function hub(behavior:Behavior={}){
  const indexBytes=body({weight_map:{'diffusion.layers.0.q.weight':behavior.target??part.split('/')[1]}});
  const shard=tensor(behavior.name,behavior.shape);
  const configBytes=behavior.config??Buffer.from('{ "num_layers": 1 }\n');
  const fetcher:FetchLike=async(input,init)=>{
    const url=new URL(input),headers=new Headers(init?.headers);
    if(url.hostname==='cdn.example.test'){
      expect(headers.get('authorization')).toBeNull();
      return ranged(shard,headers);
    }
    expect(url.origin).toBe('https://huggingface.co');
    if(url.pathname.endsWith('/refs'))return json({branches:[]});
    if(url.pathname.includes('/tree/')){
      expect(url.pathname.endsWith('/tree/'+(behavior.meta??commit))).toBe(true);
      expect(headers.get('authorization')).toBeNull();
      return json([asFile(index,indexBytes),behavior.noHash?{type:'file',path:part,size:shard.length}:asFile(part,shard),
        {type:'file',path:config,size:configBytes.length}]);
    }
    if(url.pathname.includes('/resolve/')){
      expect(url.pathname.split('/')[4]).toBe(behavior.meta??commit);
      expect(headers.get('authorization')).toBe(behavior.gated?'Bearer '+credential:null);
      if(url.pathname.endsWith('/'+index))return new Response(Uint8Array.from(indexBytes));
      if(url.pathname.endsWith('/'+config))return new Response(Uint8Array.from(configBytes));
      expect(url.pathname.endsWith('/'+part)).toBe(true);
      return new Response(null,{status:302,headers:{location:'https://cdn.example.test/range',
        'x-repo-commit':behavior.redirectCommit??commit,'x-linked-etag':'"'+sha(shard)+'"'}});
    }
    expect(headers.get('authorization')).toBeNull();
    return json({id:repo,sha:behavior.meta??commit,gated:behavior.gated?'manual':false});
  };
  return {fetcher,indexBytes,shard,configBytes};
}

describe('源站精确文件证明',()=>{
  it('在同一 HF 提交提供分片原始摘要、配置和结构凭证',async()=>{
    const {ctx}=context(),{fetcher,indexBytes,shard,configBytes}=hub();
    const proofs=createCatalogProofs(ctx,fetcher);
    expect(await proofs.inspectCatalogShardIndex(modelAsset)).toEqual({
      revision:commit,indexSha256:sha(indexBytes),indexBytes:indexBytes.length,
      shards:[{filename:part,sha256:sha(shard),approxBytes:shard.length,requiresAuth:false}],
    });
    const root={source:'hf' as const,repo,revision:'main',requiresAuth:true};
    const result=await proofs.verifyCatalogSource({kind:'directory',location:root,directory:'transformer'});
    expect(result).toMatchObject({commit,revision:commit,indexes:[{filename:index,shards:[part]}]});
    expect(result.files.find(file=>file.filename===part)).toMatchObject({bytes:shard.length,sha256:sha(shard),
      asset:{revision:commit,requiresAuth:false},safetensors:{dataBytes:4,report:{precision:'BF16'},
        tensors:[{name:'diffusion.layers.0.q.weight',dtype:'BF16',shape:[2]}]}});
    expect(result.files.find(file=>file.filename===config)).toMatchObject({sha256:sha(configBytes)});
    expect(await proofs.verifyCatalogSource({kind:'json',location:{...root,revision:commit,filename:config},
      expectedRevision:commit,expectedSnapshotSha256:result.snapshotSha256})).toMatchObject({json:{num_layers:1}});
    await expect(proofs.verifyCatalogSource({kind:'json',location:{...root,filename:config},
      expectedSnapshotSha256:'f'.repeat(64)})).rejects.toMatchObject({status:409});
  });

  it('把注册接口的真实范围、原始配置和分片头绑定到首次目录',async()=>{
    const {ctx}=context(),{fetcher,indexBytes,shard}=hub();
    const service=createCatalogProofs(ctx,fetcher);
    const query={source:'hf' as const,repo,revision:'main',requiresAuth:true};
    const listing=await service.listCatalogFiles(query);
    expect(listing).toMatchObject({revision:'main',commit,requiresAuth:false});
    const selection={...query,revision:commit,filename:part};
    const request={selection,expectedSnapshotSha256:listing.snapshotSha256};
    expect(await service.readCatalogFile({...request,kind:'access'})).toMatchObject({
      file:{bytes:shard.length,sha256:sha(shard),asset:{requiresAuth:false}},
    });
    expect(await service.readCatalogFile({...request,kind:'header'})).toMatchObject({
      file:{safetensors:{report:{precision:'BF16',tensors:1}}},
    });
    const small=await service.readCatalogFile({...request,selection:{...selection,filename:index},kind:'small',limit:indexBytes.length});
    expect(small.raw).toEqual(indexBytes);
    await expect(service.readCatalogFile({...request,kind:'small',limit:60})).rejects.toMatchObject({status:422});
    await expect(service.readCatalogFile({...request,expectedSnapshotSha256:'f'.repeat(64),kind:'access'}))
      .rejects.toMatchObject({status:409});
  });

  it('拒绝路径穿越、移动的提交、无摘要分片和伪造的张量布局',async()=>{
    const {ctx}=context();
    await expect(createCatalogProofs(ctx,hub({meta:changed}).fetcher)
      .inspectCatalogShardIndex({...modelAsset,revision:commit})).rejects.toMatchObject({status:409});
    await expect(createCatalogProofs(ctx,hub({target:'../part.safetensors'}).fetcher)
      .inspectCatalogShardIndex(modelAsset)).rejects.toThrow();
    await expect(createCatalogProofs(ctx,hub({noHash:true}).fetcher)
      .inspectCatalogShardIndex(modelAsset)).rejects.toMatchObject({status:422});
    for(const behavior of [{redirectCommit:changed},{shape:10},{name:'unexpected.tensor'}])
      await expect(createCatalogProofs(ctx,hub(behavior).fetcher)
        .verifyCatalogSource({kind:'file',location:modelAsset})).rejects.toThrow();
  });

  it('只给需要授权的官方文件发令牌，目录 API 拒绝返回机密配置',async()=>{
    const {ctx,routes}=context(),{fetcher}=hub({gated:true});
    const proofs=createCatalogProofs(ctx,fetcher);
    await expect(proofs.verifyCatalogSource({kind:'file',location:modelAsset})).rejects.toMatchObject({status:401});
    const gated=await proofs.verifyCatalogSource({kind:'file',location:{...modelAsset,requiresAuth:true}});
    expect(gated.files.every(file=>file.asset.requiresAuth)).toBe(true);
    expect(JSON.stringify(gated)).not.toContain(credential);
    registerCatalogRoutes(ctx,hub({config:body({access_token:credential})}).fetcher);
    const route=routes.get('/catalog/verify')!;
    const reply=await route.handler({method:'POST',path:route.path,query:{},params:{},headers:{},
      body:{kind:'json',location:{...modelAsset,filename:config}},signal:new AbortController().signal});
    expect(reply.status).toBe(422);
    expect(JSON.stringify(reply.body)).not.toContain(credential);
  });

  it('ModelScope 前后清单漂移及 Civitai 文件 ID 必须核准',async()=>{
    const {ctx}=context(),bytes=tensor(),path='model.safetensors';
    let trees=0;
    const ms:FetchLike=async(input,init)=>{
      const url=new URL(input);
      if(url.pathname.endsWith('/revisions'))return json({Data:{RevisionMap:{Branches:[{Revision:'master'}]}}});
      if(url.pathname.endsWith('/repo/files')){
        expect(url.searchParams.get('Revision')).toBe('master');
        return json({Data:{Files:[{Type:'blob',Path:path,Size:bytes.length,Sha256:++trees===1?sha(bytes):changed+'c'.repeat(24)}]}});
      }
      if(url.searchParams.get('FilePath')===path)return ranged(bytes,new Headers(init?.headers));
      return json({Data:{Name:'Fixture'}});
    };
    await expect(createCatalogProofs(ctx,ms).verifyCatalogSource({kind:'file',
      location:{source:'modelscope',repo,revision:'master',filename:path}})).rejects.toMatchObject({status:409});
    let replaceFile=false,versionReads=0;
    const civitai:FetchLike=async(input,init)=>{
      const url=new URL(input);
      if(url.pathname==='/api/v1/models/12')return json({modelVersions:[{id:22}]});
      if(url.pathname==='/api/v1/model-versions/22')return json({id:22,modelId:12,files:[
        {id:31,name:path,sizeKB:11,hashes:{SHA256:replaceFile&&++versionReads>1?'e'.repeat(64):sha(bytes)}},
        {id:32,name:path,sizeKB:20,hashes:{SHA256:'d'.repeat(64)}}]});
      expect(url.searchParams.get('fileId')).toBe('31');
      return ranged(bytes,new Headers(init?.headers));
    };
    const verified=createCatalogProofs(ctx,civitai);
    const selection={source:'civitai' as const,repo:'12',revision:'22',filename:path};
    expect(await verified.resolveCivitaiModelForVersion('22',true)).toBe('12');
    await expect(verified.verifyCatalogSource({kind:'file',location:selection})).rejects.toMatchObject({status:422});
    expect(await verified.verifyCatalogSource({kind:'file',location:{...selection,fileId:'31'}}))
      .toMatchObject({files:[{bytes:bytes.length,asset:{repoOrUrl:'https://civitai.com/api/download/models/22?fileId=31'}}]});
    replaceFile=true;
    await expect(verified.verifyCatalogSource({kind:'file',location:{...selection,fileId:'31'}}))
      .rejects.toMatchObject({status:409});
  });
});
