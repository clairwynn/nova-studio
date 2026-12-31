import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {describe,expect,it} from 'vitest';
import type {PluginContext,PluginRouteDefinition} from '@stelaxis/plugin-sdk';
import {registerCatalogRoutes} from '../src/catalogRoutes.js';
import {readHeader} from '../src/modelHeaderProbe.js';
import {buildStorageFavorite} from '../src/favoriteIdentity.js';
import {validateDraft,EMPTY_FORM} from '../src/sourceDraft.js';
import {validateHttpUrl} from '../src/urlGuard.js';
import {partProgram} from '../src/sessionParts.js';
import {installKind} from '../src/artifactKind.js';
import {writeCacheEntryAtomic} from '../src/cacheIndex.js';
import type {FetchLike,ModelSourceEntry} from '../src/types.js';

const json=(body:unknown,headers?:HeadersInit)=>new Response(JSON.stringify(body),{headers});
const root='https://huggingface.co';
const commit='c'.repeat(40),digest='d'.repeat(64);
function fixture(fetcher:FetchLike){
  const handlers=new Map<string,PluginRouteDefinition>();
  const ctx={registerRoute:(route:PluginRouteDefinition)=>handlers.set(route.path,route),events:{},
    settings:{get:(_:string,fallback:unknown)=>fallback,getCore:(name:string,fallback:unknown)=>name==='hfToken'?'fixture-private':fallback},
    subscriptions:[]} as unknown as PluginContext;
  registerCatalogRoutes(ctx,fetcher);
  return (route:string,query:Record<string,string>)=>handlers.get('/catalog/'+route)!.handler({query,method:'GET',
    path:'/catalog/'+route,params:{},headers:{},body:undefined,signal:new AbortController().signal});
}

describe('三源合成目录',()=>{
  it('拒绝维度与字节数矛盾的张量及两次 Range 之间丢失的版本凭据',async()=>{
    const header=Buffer.from(JSON.stringify({w:{dtype:'F32',shape:[1],data_offsets:[0,4]}}));
    expect(()=>readHeader(Buffer.from(JSON.stringify({w:{dtype:'F32',shape:[2],data_offsets:[0,4]}})),4)).toThrow(/字节数/);
    const size=header.length+12, filename='base.safetensors';
    const prefix=Buffer.alloc(8);prefix.writeBigUInt64LE(BigInt(header.length));
    const call=fixture(async(input,init)=>{
      const url=new URL(input);
      if(url.pathname.endsWith('/refs'))return json({branches:[{name:'main',targetCommit:commit}]});
      if(url.pathname.includes('/tree/'))return json([{type:'file',path:filename,size}]);
      if(url.pathname.includes('/resolve/')){
        const first=new Headers(init?.headers).get('Range')==='bytes=0-7';
        return first?new Response(prefix,{status:206,headers:{etag:'"v1"','content-range':'bytes 0-7/'+size}}):
          new Response(header,{status:206,headers:{'content-range':'bytes 8-'+(7+header.length)+'/'+size}});
      }
      return json({sha:commit});
    });
    expect((await call('inspect',{source:'hf',repo:'Example/Unit',filename})).status).toBe(409);
  });

  it('解析 HF 分页树和分支，并且只读取给定 safetensors 字节范围',async()=>{
    const header=Buffer.from(JSON.stringify({
      'layers.1.q':{dtype:'BF16',shape:[2],data_offsets:[0,4]},
      'layers.2.k':{dtype:'F32',shape:[1],data_offsets:[4,8]},
    }));
    const start=Buffer.alloc(8);start.writeBigUInt64LE(BigInt(header.length));
    const total=16+header.length,file='transformer/base-bf16.safetensors';
    const handler=fixture(async(input,init)=>{
      const url=new URL(input);
      expect(new Headers(init?.headers).get('authorization')).toBeNull();
      if(url.pathname==='/api/models')return json([{id:'Example/Fixture',pipeline_tag:'text-to-image',sha:commit}]);
      if(url.pathname.endsWith('/refs'))return json({branches:[{name:'main',targetCommit:commit}]});
      if(url.pathname==='/api/models/Example/Fixture')return json({sha:commit});
      if(url.pathname.endsWith('/tree/'+commit)){
        if(!url.searchParams.has('cursor'))return json([{type:'directory',path:'transformer'}],
          {link:'<'+root+url.pathname+'?cursor=after>; rel="next"'});
        return json([{type:'file',path:file,lfs:{oid:digest,size:total}},{type:'file',path:'scheduler/config.json',size:600}]);
      }
      const range=new Headers(init?.headers).get('Range');
      expect(url.pathname).toContain('/resolve/'+commit+'/');
      if(range==='bytes=0-7')return new Response(start,{status:206,headers:{'content-range':'bytes 0-7/'+total,etag:'"fixture"'}});
      expect(range).toBe('bytes=8-'+(7+header.length));
      return new Response(header,{status:206,headers:{'content-range':'bytes 8-'+(7+header.length)+'/'+total,etag:'"fixture"'}});
    });
    const found=await handler('search',{source:'hf',q:'Fixture'});
    expect(found.body).toMatchObject({models:[{repo:'Example/Fixture',kind:'base'}]});
    const tree=await handler('files',{source:'hf',repo:'Example/Fixture',auth:'1'});
    expect(tree.body).toMatchObject({commit,tree:{folders:[{name:'transformer',files:[{path:file,sha256:digest,precision:'BF16'}]},
      {name:'scheduler',files:[{role:'scheduler'}]}]}});
    const checked=await handler('inspect',{source:'hf',repo:'Example/Fixture',filename:file,auth:'1'});
    expect(checked.body).toMatchObject({header:{architecture:'weights',layers:3,tensors:2,
      precisionBreakdown:[{dtype:'BF16',bytes:4},{dtype:'F32',bytes:4}]}});
  });

  it('读取 ModelScope PUT 查询和分支清单，分片缺失时报告 422',async()=>{
    const handler=fixture(async(input,init)=>{
      const u=new URL(input);
      expect(u.origin).toBe('https://modelscope.cn');
      if(u.pathname.endsWith('/dolphin/models')){
        expect(init?.method).toBe('PUT');
        expect(JSON.parse(String(init?.body))).toMatchObject({PageSize:20,Target:'unit'});
        return json({Data:{Model:{Models:[{Path:'Example',Name:'Unit',ChineseName:'夹具'}]}}});
      }
      if(u.pathname.endsWith('/revisions'))return json({Data:{RevisionMap:{Branches:[{Revision:'master',CommitId:commit}],Tags:[{Revision:'v1'}]}}});
      if(u.pathname.endsWith('/files'))return json({Data:{Files:[{Type:'blob',Path:'weights/a.safetensors.index.json',Size:40},
        {Type:'blob',Path:'weights/one.safetensors',Size:12,Sha256:digest}]}});
      if(u.searchParams.get('FilePath')?.endsWith('.index.json'))return json({weight_map:{denoise:'missing.safetensors'}});
      return json({Data:{Name:'Unit'}});
    });
    expect((await handler('search',{source:'modelscope',q:'unit'})).body).toMatchObject({models:[{repo:'Example/Unit',name:'夹具'}]});
    expect((await handler('files',{source:'modelscope',repo:'Example/Unit'})).body).toMatchObject({
      branches:[{name:'master',commit},{name:'v1'}],files:[{path:'weights/a.safetensors.index.json'},{sha256:digest}],
    });
    const result=await handler('inspect',{source:'modelscope',repo:'Example/Unit',filename:'weights/a.safetensors.index.json'});
    expect(result.status).toBe(422);expect(result.body).toMatchObject({message:expect.stringContaining('missing.safetensors')});
  });

  it('保留 Civitai 精确的文件 ID，并拒绝下载 HTML 和忽略 Range 的响应',async()=>{
    let behavior='html';
    const handler=fixture(async(input,init)=>{
      const u=new URL(input);
      if(u.pathname==='/api/v1/models')return json({items:[{id:12,name:'Fixture',type:'LORA',modelVersions:[{id:22}]}]});
      if(u.pathname.endsWith('/models/12'))return json({modelVersions:[{id:22}]});
      if(u.pathname.endsWith('/model-versions/22'))return json({id:22,modelId:12,files:[
        {id:31,name:'one.safetensors',sizeKB:1,hashes:{SHA256:digest},metadata:{fp:'fp16'}},
        {id:32,name:'two.safetensors',sizeKB:2},
      ]});
      expect(u.searchParams.get('fileId')).toBe('31');
      expect(new Headers(init?.headers).get('Range')).toBe('bytes=0-7');
      return behavior==='html'?new Response('<html/>',{headers:{'content-type':'text/html'}}):new Response('binary');
    });
    expect((await handler('search',{source:'civitai',q:'Fixture',kind:'lora'})).body).toMatchObject({models:[{revision:'22'}]});
    const tree=await handler('files',{source:'civitai',repo:'12'});
    const link='https://civitai.com/api/download/models/22?fileId=31';
    expect(tree.body).toMatchObject({files:[{sourceUrl:link,precision:'FP16',sha256:digest,bytes:1024},{bytes:2048}]});
    const asset={role:'lora_base' as const,sourceType:'civitai' as const,repoOrUrl:link,revision:'22',
      filename:'one.safetensors',targetSubdir:'',requiresAuth:false};
    expect(buildStorageFavorite({id:'fixture',name:'夹具',category:'lora'} as ModelSourceEntry,asset)?.asset.repoOrUrl).toBe(link);
    expect(validateDraft({...EMPTY_FORM,sourceType:'civitai',name:'夹具',repoOrUrl:link,approxBytes:'1024'})).toBeNull();
    expect(validateDraft({...EMPTY_FORM,name:'夹具',sourceType:'direct_url',repoOrUrl:'http://example.test/a'})).toContain('HTTPS');
    expect(validateDraft({...EMPTY_FORM,name:'夹具',sourceType:'direct_url',repoOrUrl:'https://example.test/a?API_KEY=fixture'})).toContain('密钥');
    expect(()=>validateHttpUrl('https://example.test/a?refresh_token=fixture')).toThrow('密钥');
    for(const mode of ['html','stream']){
      behavior=mode;
      expect((await handler('inspect',{source:'civitai',repo:'12',filename:'one.safetensors'})).status).toBe(422);
    }
  });

  it('受限 HF 文件头只在官方源携带凭据，跨源响应不接收凭据',async()=>{
    const handler=fixture(async(input,init)=>{
      const u=new URL(input),auth=new Headers(init?.headers).get('authorization');
      if(u.hostname==='handoff.example.test'){
        expect(auth).toBeNull();
        return new Response('<html/>',{headers:{'content-type':'text/html'}});
      }
      expect(auth).toBe(u.pathname.includes('/resolve/')?'Bearer fixture-private':null);
      if(u.pathname.endsWith('/refs'))return json({branches:[]});
      if(u.pathname.includes('/tree/'))return json([{type:'file',path:'test.safetensors',size:100}]);
      if(u.pathname.includes('/resolve/'))return new Response(null,{status:302,headers:{location:'https://handoff.example.test/file'}});
      return json({gated:'manual',sha:commit});
    });
    expect((await handler('inspect',{source:'hf',repo:'Example/Unit',filename:'test.safetensors',auth:'1'})).status).toBe(422);
  });
});

it('只清除复核签名匹配的已知任务残件，拒绝硬链接暂存',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sx-residue-'));
  const id='0f2ee37d-73e0-42bb-830f-563c60234df8';
  const input=path.join(dir,'source.bin');
  const file=path.join(dir,'selected.bin.failed-'+id+'.part');
  const staged=path.join(dir,'selected.stage.'+id+'.0');
  function run(shapes:{dir:string;shape:string;key:string;remove?:string}[]){
    const param=Buffer.from(JSON.stringify(shapes)).toString('base64');
    const result=spawnSync('python',['-I','-B','-X','utf8','-',param],{input:partProgram,encoding:'utf8',windowsHide:true});
    expect(result.status,result.stderr).toBe(0);
    return JSON.parse(result.stdout.trim().slice('STELAXIS_PARTS:'.length)) as {key:string;signature:string;size:number}[];
  }
  try{
    fs.writeFileSync(input,'preserved');
    fs.writeFileSync(file,'failed result');
    fs.mkdirSync(staged);
    fs.linkSync(input,path.join(staged,'linked.bin'));
    const failed={dir:file,shape:'failed',key:'a'.repeat(64)},stage={dir:staged,shape:'stage',key:'b'.repeat(64)};
    const hit=run([failed,stage]);
    expect(hit).toEqual([{key:failed.key,signature:expect.any(String),size:13,updated:expect.any(Number)}]);
    fs.appendFileSync(file,' updated');
    expect(run([{...failed,remove:hit[0]!.signature}])).toEqual([]);
    expect(fs.existsSync(file)).toBe(true);
    const verified=run([failed])[0]!;
    expect(run([{...failed,remove:verified.signature}])).toHaveLength(1);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(input,'utf8')).toBe('preserved');
    expect(fs.existsSync(staged)).toBe(true);
  }finally{fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});}
},30000);

it('异步写回可刷新同一可变键，保留旧缓存上的非清单文件',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sx-atomic-'));
  try{
    const sourcePath=path.join(dir,'input.bin');
    const options={cacheRoot:path.join(dir,'cache'),keyInput:{sourceType:'huggingface' as const,repoOrUrl:'demo/sample',filename:'weight.bin'},
      mode:'file' as const,sourcePath,metadata:{role:'vae' as const,targetSubdir:'vae',requiresAuth:false}};
    fs.writeFileSync(sourcePath,'first bytes');
    const first=await writeCacheEntryAtomic(options);
    fs.writeFileSync(path.join(first.entryDir,'sidecar.user'),'keep');
    fs.writeFileSync(sourcePath,'updated bytes');
    const second=await writeCacheEntryAtomic({...options,replaceExisting:true});
    expect(second.cacheKey).toBe(first.cacheKey);
    expect(second.marker).toMatchObject({role:'vae',targetSubdir:'vae'});
    expect(second.marker.sha256).not.toBe(first.marker.sha256);
    expect(fs.readFileSync(path.join(second.entryDir,'weight.bin'),'utf8')).toBe('updated bytes');
    const models=path.dirname(second.entryDir);
    const preserved=fs.readdirSync(models).find(name=>name.startsWith('.broken.'));
    expect(preserved).toBeTruthy();
    expect(fs.readFileSync(path.join(models,preserved!,'sidecar.user'),'utf8')).toBe('keep');
    await expect(installKind(sourcePath,'models/vae/input.bin')).resolves.toBe('vae');
    await expect(installKind(sourcePath,'checkpoints/input.ckpt')).resolves.toBe('model');
  }finally{fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});}
});
