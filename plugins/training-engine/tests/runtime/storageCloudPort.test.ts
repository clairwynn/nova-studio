import {createHash} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import type {ModelAssetSource,PluginContext,StorageCloudProvider} from '@stelaxis/plugin-sdk';
import {CatalogReader} from '../../src/cloudProof/catalog.js';
import type {Selection} from '../../src/cloudProof/ports.js';
import {createCloudReviewPorts} from '../../src/cloudProof/storagePort.js';

const commit='b'.repeat(40),snapshot='7'.repeat(64),digest='8'.repeat(64);
const repo='Example/Repo';
const indexPath='transformer/model.safetensors.index.json';
const weightPath='transformer/model-00001-of-00001.safetensors';
const tensor='layers.0.proj';
const raw=Buffer.from(JSON.stringify({weight_map:{[tensor]:'model-00001-of-00001.safetensors'}}));
const rawSha=createHash('sha256').update(raw).digest('hex');
const query={source:'hf' as const,repo,revision:'main',requiresAuth:false};
const model=(filename:string):ModelAssetSource=>({sourceType:'huggingface',repoOrUrl:repo,revision:commit,
  role:'auxiliary',targetSubdir:'',requiresAuth:false,filename});
const cvUrl='https://civitai.com/api/download/models/22?fileId=31';

type ReadRequest={kind:'access'|'header'|'small';limit?:number;selection:Selection;expectedSnapshotSha256:string};
type Options={signal:AbortSignal};
function provider(){
  let headerName=tensor,observedSize=100,indexBytes:Uint8Array=raw,removeShard=false,afterRead:()=>void=()=>{};
  const listCatalogFiles=vi.fn(async(selection:typeof query | {source:'civitai';repo:string;revision:string;requiresAuth:boolean},_options:Options)=>{
    if(selection.source==='civitai')return {...selection,snapshotSha256:snapshot,files:[
      {path:'part.safetensors',sha256:digest,fileId:'31',sourceUrl:cvUrl,requiresAuth:false},
    ]};
    return {source:'hf',repo,revision:selection.revision,commit,snapshotSha256:snapshot,requiresAuth:false,files:[
      {path:'.gitattributes',bytes:0,requiresAuth:false},
      {path:'transformer/model.bin.index.json',bytes:12,requiresAuth:false},
      {path:indexPath,bytes:raw.length,sha256:rawSha,requiresAuth:false},
      ...(!removeShard?[{path:weightPath,bytes:100,sha256:digest,requiresAuth:false}]:[]),
    ]};
  });
  const readCatalogFile=vi.fn(async(request:ReadRequest,_options:Options)=>{
    const {selection,kind}=request;
    const isIndex=selection.filename===indexPath,isCivitai=selection.source==='civitai';
    const sha256=isIndex?rawSha:digest,bytes=isIndex?raw.length:observedSize;
    const asset={...model(selection.filename),sha256,approxBytes:bytes,
      ...(isCivitai?{sourceType:'civitai',repoOrUrl:cvUrl,revision:'22'}:{})};
    afterRead();
    return {commit:isCivitai?undefined:commit,file:{filename:selection.filename,bytes,sha256,asset,
      ...(kind==='header'?{safetensors:{headerBytes:88,headerSha256:'9'.repeat(64),dataBytes:4,
        report:{architecture:'weights',precision:'BF16',tensors:1},tensors:[{name:headerName}]}}:{})},
      ...(kind==='small'?{raw:indexBytes}:{})};
  });
  const resolveCivitaiModelForVersion=vi.fn(async(_version:string,_requiresAuth:boolean,_options:Options)=>'12');
  const checkSourceAccess=vi.fn();
  const actual={id:'stelaxis.storage-cloud',listCatalogFiles,readCatalogFile,resolveCivitaiModelForVersion,
    checkSourceAccess} as unknown as StorageCloudProvider;
  return {actual,listCatalogFiles,readCatalogFile,checkSourceAccess,resolveCivitaiModelForVersion,
    wrongHeader:()=>{headerName='unexpected.tensor';},wrongBytes:()=>{observedSize=99;},
    wrongRaw:()=>{indexBytes=new Uint8Array(raw.length);},
    omitShard:()=>{removeShard=true;},onRead:(callback:()=>void)=>{afterRead=callback;}};
}
function context(initial:StorageCloudProvider|null){
  let current=initial;
  const ctx={registry:{getStorageProvider:(id:string)=>id==='stelaxis.storage-cloud'?current:null}} as unknown as PluginContext;
  return {ports:createCloudReviewPorts(ctx),replace:(provider:StorageCloudProvider|null)=>{current=provider;}};
}

it('wires CatalogReader to actual registry operations for a pinned indexed component',async()=>{
  const storage=provider(),{ports}=context(storage.actual),signal=new AbortController().signal;
  const reader=new CatalogReader(ports,signal,true);
  const tree=await reader.tree(query);
  expect(tree.files).toContainEqual(expect.objectContaining({path:'.gitattributes'}));
  expect(tree.files).not.toContainEqual(expect.objectContaining({path:'transformer/model.bin.index.json'}));
  const [index]=reader.files(tree,path=>path===indexPath);
  const [weight]=reader.files(tree,path=>path===weightPath);
  expect(await reader.members(query,tree,index!)).toEqual(new Set(['model-00001-of-00001.safetensors']));
  expect(await reader.publish(query,tree,weight!,weightPath)).toMatchObject({
    bytes:100,sha256:digest,precision:'BF16',asset:{revision:commit,filename:weightPath,requiresAuth:false},
  });
  expect(ports.getStorage()).toBe(ports.getStorage());
  expect(storage.checkSourceAccess).not.toHaveBeenCalled();
  expect(storage.readCatalogFile.mock.calls.map(([request])=>[request.kind,request.selection.revision,request.expectedSnapshotSha256]))
    .toEqual([['small',commit,snapshot],['access',commit,snapshot],['header',commit,snapshot]]);
});

it('rejects missing shards, changed bytes and tensor names that diverge from the actual header',async()=>{
  const storage=provider();
  const {ports}=context(storage.actual),signal=new AbortController().signal;
  const reader=new CatalogReader(ports,signal,true);
  const tree=await reader.tree(query);
  const [index]=reader.files(tree,path=>path===indexPath);
  const [weight]=reader.files(tree,path=>path===weightPath);
  storage.wrongRaw();
  await expect(reader.members(query,tree,index!)).rejects.toThrow();
  storage.wrongBytes();
  await expect(reader.publish(query,tree,weight!,weightPath)).rejects.toThrow();
  const missing=provider();
  missing.omitShard();
  const missingReader=new CatalogReader(context(missing.actual).ports,new AbortController().signal,true);
  const incomplete=await missingReader.tree(query);
  const [lone]=missingReader.files(incomplete,path=>path===indexPath);
  await expect(missingReader.members(query,incomplete,lone!)).rejects.toThrow();
  const mismatch=provider();
  const mismatchReader=new CatalogReader(context(mismatch.actual).ports,new AbortController().signal,true);
  const source=await mismatchReader.tree(query);
  await mismatchReader.members(query,source,index!);
  mismatch.wrongHeader();
  await expect(mismatchReader.publish(query,source,weight!,weightPath)).rejects.toThrow();
});

it('measures Civitai through its exact file ID and never forwards the access caller token',async()=>{
  const storage=provider(),{ports}=context(storage.actual),signal=new AbortController().signal;
  const source={source:'civitai' as const,repo:'12',revision:'22',requiresAuth:false};
  expect(await ports.catalog.civitaiModelForVersion?.('22',false,signal)).toBe('12');
  await ports.catalog.list(source,signal);
  const reply=await ports.getStorage()!.checkSourceAccess({
    sourceType:'civitai',repoOrUrl:cvUrl,revision:'22',filename:'part.safetensors',signal,requiresAuth:true,
    token:'synthetic-caller-token',
  });
  expect(reply).toMatchObject({ok:true,metadata:{linkedSize:100}});
  const [request]=storage.readCatalogFile.mock.calls[0]!;
  expect(request).toEqual({kind:'access',selection:{...source,filename:'part.safetensors',fileId:'31'},expectedSnapshotSha256:snapshot});
  expect(JSON.stringify(request)).not.toContain('synthetic-caller-token');
  expect(storage.checkSourceAccess).not.toHaveBeenCalled();
  expect((await ports.getStorage()!.checkSourceAccess({sourceType:'civitai',repoOrUrl:cvUrl+'&token=synthetic',
    revision:'22',filename:'part.safetensors',signal})).ok).toBe(false);
});

it('drops in-flight evidence when the registry provider is replaced and disallows reads without a scoped listing',async()=>{
  const storage=provider(),{ports,replace}=context(storage.actual),signal=new AbortController().signal;
  await expect(ports.catalog.inspect({...query,revision:commit,filename:weightPath},signal)).rejects.toThrow();
  const old=ports.getStorage();
  await ports.catalog.list(query,signal);
  storage.onRead(()=>replace(provider().actual));
  await expect(ports.catalog.readSmall(model(indexPath),16*1024**2,signal)).rejects.toThrow();
  expect(ports.getStorage()).not.toBe(old);
  replace(null);
  expect(ports.getStorage()).toBeUndefined();
});
