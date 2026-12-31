import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect,it,vi } from 'vitest';
import type { ModelAssetSource,PluginContext,PluginRouteDefinition } from '@stelaxis/plugin-sdk';
import { registerStorageRoutes } from '../src/routes.js';
import { checkSourceAccess,resolveModelAssetSource } from '../src/sources.js';
import { computeModelCacheKey,writeCacheEntryAtomic,verifyCacheEntry } from '../src/cacheIndex.js';
import { inspectMetadata,localInventory,prepareLocalInventory } from '../src/cacheInventory.js';
import { PYTHON_MODEL_VALIDATION } from '../src/pythonModelValidation.js';
import { PYTHON_SOURCE_VERSION } from '../src/pythonSourceVersion.js';

const asset=(patch:Partial<ModelAssetSource>={}):ModelAssetSource=>({
  role:'transformer',sourceType:'huggingface',repoOrUrl:'sample/assets',
  targetSubdir:'models',requiresAuth:false,revision:'main',...patch,
});

it('keeps URL filenames and revisions in the actual plan and cache identity',()=>{
  const hf=asset({repoOrUrl:'https://huggingface.co/sample/assets/blob/v2/sub/model.safetensors'});
  const planned=resolveModelAssetSource(hf,{preferMirror:true});
  expect(planned).toMatchObject({downloadMode:'file',downloadUrl:'https://hf-mirror.com/sample/assets/resolve/v2/sub/model.safetensors',
    asset:{revision:'v2',filename:'sub/model.safetensors'}});
  expect(computeModelCacheKey(hf)).toBe(computeModelCacheKey(planned.asset));
  expect(resolveModelAssetSource(asset({sourceType:'modelscope',
    repoOrUrl:'https://modelscope.cn/models/team/pack/resolve/v3/m.bin'})))
    .toMatchObject({downloadMode:'file',asset:{revision:'v3',filename:'m.bin'}});
  expect(()=>resolveModelAssetSource(asset({repoOrUrl:'https://huggingface.co/sample/assets/tree/main/files'}))).toThrow();
});

it('follows validated redirects, retries a Range request and preserves safe upstream metadata',async()=>{
  const calls:{url:string;method:string|undefined;auth:string|null;range:string|null}[]=[];
  const commit='b'.repeat(40);
  const result=await checkSourceAccess({...asset({requiresAuth:true,filename:'file.safetensors'}),token:'fixture-only',preferMirror:true,
    fetchImpl:async(url,options)=>{
      const headers=new Headers(options?.headers);
      calls.push({url,method:options?.method,auth:headers.get('authorization'),range:headers.get('range')});
      if(calls.length===1)return new Response(null,{status:302,headers:{
        location:'https://cdn.example.test/model?Signature=nonpublic', 'x-repo-commit':commit,'x-linked-size':'1024',
      }});
      if(calls.length===2)return new Response(null,{status:405});
      return new Response(new Uint8Array([2]),{status:206,headers:{
        'content-range':'bytes 0-0/1024','content-length':'1','content-type':'application/octet-stream',
        etag:'"revision-two"','content-disposition':'attachment; filename=file.safetensors',
      }});
    }});
  expect(result).toMatchObject({ok:true,metadata:{repoCommit:commit,contentLength:1024,linkedSize:1024,
    etag:'"revision-two"',contentType:'application/octet-stream',contentDisposition:'attachment; filename=file.safetensors'}});
  expect(calls[0]).toMatchObject({url:'https://huggingface.co/sample/assets/resolve/main/file.safetensors',
    method:'HEAD',auth:'Bearer fixture-only'});
  expect(calls.slice(1).map(c=>[c.method,c.auth,c.range])).toEqual([['HEAD',null,null],['GET',null,'bytes=0-0']]);
  expect(JSON.stringify(result)).not.toContain('nonpublic');
});

it('does not combine a redirect commit or linked size with a different final file',async()=>{
  const wanted='b'.repeat(40),other='c'.repeat(40);
  for(const final of [
    {'x-repo-commit':other,'content-length':'1024'},
    {'x-repo-commit':wanted,'content-length':'1025'},
  ]){
    let requests=0;
    const result=await checkSourceAccess({...asset({filename:'file.safetensors'}),fetchImpl:async()=>++requests===1?
      new Response(null,{status:302,headers:{
        location:'https://cdn.example.test/source','x-repo-commit':wanted,'x-linked-size':'1024',
      }}):new Response(null,{headers:final})});
    expect(result).toMatchObject({ok:false,statusCode:409});
    expect(result.metadata).toBeUndefined();
  }
  const pinned=await checkSourceAccess({...asset({filename:'file.safetensors',revision:wanted}),
    fetchImpl:async()=>new Response(null,{headers:{'x-repo-commit':other,'content-length':'1024'}})});
  expect(pinned).toMatchObject({ok:false,statusCode:409});
});

it('rejects login redirects and 200 HTML while leaving public mirror requests anonymous',async()=>{
  const lookup=vi.fn(async(_url:string,options?:RequestInit)=>{
    expect(new Headers(options?.headers).has('authorization')).toBe(false);
    return new Response(null,{status:302,headers:{location:'/login'}});
  });
  const denied=await checkSourceAccess({...asset({filename:'file.safetensors'}),token:'not-for-mirror',preferMirror:true,fetchImpl:lookup});
  expect(denied).toMatchObject({ok:false,statusCode:401});
  expect(lookup).toHaveBeenCalledOnce();
  expect(lookup.mock.calls[0]?.[0]).toContain('hf-mirror.com');
  const html=await checkSourceAccess({...asset({filename:'file.safetensors'}),
    fetchImpl:async()=>new Response('<html>sign in</html>',{headers:{'content-type':'text/html'}})});
  expect(html).toMatchObject({ok:false,detail:expect.stringContaining('HTML')});
});

it('builds the inventory from metadata without opening or hashing weights',async()=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'stelaxis-storage-index-'));
  try{
    const local=path.join(folder,'source.bin'),root=path.join(folder,'cache');
    fs.writeFileSync(local,'data');
    const result=await writeCacheEntryAtomic({cacheRoot:root,keyInput:asset({filename:'source.bin'}),mode:'file',sourcePath:local});
    const weight=path.join(result.entryDir,'source.bin');
    fs.writeFileSync(weight,'DIFF');
    const access=vi.spyOn(fs.promises,'open');
    try{
      const cache=localInventory(),[left,right]=await Promise.all([cache.read(root),cache.read(root)]);
      expect(left).toBe(right);
      expect(left).toMatchObject({entryCount:1,totalBytes:4,invalidCount:0});
      expect(access.mock.calls.every(([name])=>String(name)!==weight)).toBe(true);
    }finally{access.mockRestore();}
    expect(verifyCacheEntry(root,result.cacheKey).valid).toBe(false);
    fs.truncateSync(weight,1);
    expect(await inspectMetadata(root)).toMatchObject({entryCount:0,totalBytes:0,invalidCount:1});
  }finally{
    if(path.dirname(fs.realpathSync.native(folder))!==fs.realpathSync.native(os.tmpdir()))throw new Error('invalid fixture path');
    fs.rmSync(folder,{recursive:true,force:true});
  }
});

it('in the isolated worker rejects fake weight formats, truncation and invalid shard references',()=>{
  const python=String.raw`import hashlib,json,os,re,sys,tempfile,urllib.request
def audit(event,values):
    if event in ('socket.connect','socket.getaddrinfo'): raise AssertionError('network forbidden')
sys.addaudithook(audit)
def validate_cache_rel_path(name):
    return not (name.startswith("/") or ".." in name.split("/"))
`+PYTHON_MODEL_VALIDATION.join('\n')+'\n'+PYTHON_SOURCE_VERSION.join('\n')+String.raw`
def fails(action):
    try: action()
    except (ValueError, RuntimeError): return
    raise AssertionError("invalid format accepted")
with tempfile.TemporaryDirectory(dir=os.environ.get("TMP")) as root:
    fp=os.path.join(root,"a.safetensors")
    def save(data):
        with open(fp,"wb") as stream: stream.write(data)
    data=json.dumps({"t":{"dtype":"F16","shape":[1],"data_offsets":[0,2]}}).encode()
    honest=len(data).to_bytes(8,"little")+data+b"xx"
    save(honest)
    validate_model_file(fp,fp,"")
    save(honest[:-1])
    fails(lambda:validate_model_file(fp,fp,""))
    for dtype,shape in [("F16",[2]),("F32",[1]),("F16",[0]),("UNKNOWN",[1]),("F16",[1]*65)]:
        bad=json.dumps({"t":{"dtype":dtype,"shape":shape,"data_offsets":[0,2]}}).encode()
        save(len(bad).to_bytes(8,"little")+bad+b"xx")
        fails(lambda:validate_model_file(fp,fp,""))
    save(b"<!doctype html> login")
    fails(lambda:validate_model_file(fp,fp,"a"*64))
    index=os.path.join(root,"a.safetensors.index.json")
    with open(index,"w",encoding="utf-8") as stream: json.dump({"weight_map":{"t":"../bad.safetensors"}},stream)
    fails(lambda:shard_names(index))
assert pinned_task({"sourceType":"huggingface","revision":"1"*40})
assert not pinned_task({"sourceType":"huggingface","revision":"main"})
print("ok")
`;
  const result=spawnSync('python',['-I','-B','-X','utf8','-'],{input:python,encoding:'utf8',windowsHide:true});
  expect(result.status,result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe('ok');
});

it.each(['local','remote_drive'] as const)('overlaps provider lookup only with local metadata (%s)',async mode=>{
  const routes=new Map<string,PluginRouteDefinition>();
  const overview=vi.fn(async()=>({sessions:[]}));
  const get=vi.fn((key:string,fallback:unknown)=>key==='cacheMode'?mode:fallback);
  const ctx={
    appDataRoot:os.tmpdir(),settings:{get,getCore:(_:string,fallback:unknown)=>fallback},
    registry:{listComputeProviders:()=>[{getOverview:overview}],listTrainingEngines:()=>[]},
    registerRoute:(route:PluginRouteDefinition)=>routes.set(route.method+' '+route.path,route),
  } as unknown as PluginContext;
  let finish!:()=>void;
  const held=new Promise<void>(resolve=>{finish=resolve;});
  const inventory=vi.fn(async (_settings:unknown)=>{await held;return [];});
  type Args=Parameters<typeof registerStorageRoutes>;
  registerStorageRoutes(ctx,{list:()=>[]} as unknown as Args[1],new Set(),
    {inventory} as unknown as Args[3],{} as Args[4]);
  const read=routes.get('GET /sources')!.handler;
  const response=read({method:'GET',path:'/sources',query:{},params:{},body:null,headers:{},signal:new AbortController().signal});
  try{
    expect(inventory).toHaveBeenCalledWith(expect.objectContaining({cacheMode:mode}));
    expect(overview).toHaveBeenCalledTimes(mode==='local'?1:0);
  }finally{finish();}
  expect((await response).body).toMatchObject({ok:true,sources:[],status:{computeAvailable:true}});
  expect(overview).toHaveBeenCalledTimes(1);
  expect(get.mock.calls.filter(([key])=>key==='cacheMode')).toHaveLength(1);
});

it('prepares only the latest local inventory and stops scheduling on disposal',async()=>{
  let root='';
  const names:string[]=[];
  let finish!:()=>void;
  const held=new Promise<void>(resolve=>{finish=resolve;});
  const job=prepareLocalInventory(()=>root,async dir=>{names.push(dir);await held;});
  for(const ignored of ['','relative','//host/share','\\\\host\\share']){
    root=ignored;job.schedule();await Promise.resolve();
  }
  expect(names).toEqual([]);
  const first=path.join(os.tmpdir(),'first'),next=path.join(os.tmpdir(),'latest');
  root=first;
  job.schedule();job.schedule();await Promise.resolve();
  expect(names).toEqual([first]);
  root=path.join(os.tmpdir(),'inactive');job.schedule();
  root=next;job.schedule();
  finish();
  await new Promise<void>(resolve=>setImmediate(resolve));
  expect(names).toEqual([first,next]);
  job.schedule();job.dispose();job.schedule();
  await new Promise<void>(resolve=>setImmediate(resolve));
  expect(names).toEqual([first,next]);
});
