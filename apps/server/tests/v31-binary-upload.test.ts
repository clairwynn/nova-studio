import {createHash,randomBytes} from 'node:crypto';
import fs from 'node:fs';
import {request,type ClientRequest} from 'node:http';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {gzipSync} from 'node:zlib';
import {afterEach,expect,it} from 'vitest';
import studio from '../../../plugins/dataset-studio/src/server.js';
import {createStelaxisServer,type StelaxisServerContext} from '../src/app.js';

const requireDataset=createRequire(new URL('../../../plugins/dataset-studio/package.json',import.meta.url));
const AdmZip=requireDataset('adm-zip') as new()=>{addFile(name:string,bytes:Buffer):void;toBuffer():Buffer};
const {PNG}=requireDataset('pngjs') as {PNG:{
  new(options:{width:number;height:number}):{data:Buffer};sync:{write(image:{data:Buffer}):Buffer}
}};
const pixels=new PNG({width:2,height:2});
pixels.data.fill(255);
const image=PNG.sync.write(pixels);
const zip=(files:Record<string,Buffer>)=>{
  const archive=new AdmZip();
  for(const [filename,bytes] of Object.entries(files))archive.addFile(filename,bytes);
  return archive.toBuffer();
};
const fixtureKey=Symbol.for('stelaxis.test.binary-upload.studio');
const globals=globalThis as Record<symbol,unknown>;
const id='ext.upload-doc31';
const base='/api/plugins/'+id;
const headers={host:'127.0.0.1:8675','content-type':'application/octet-stream'};
let root='',dataDir='',ctx:StelaxisServerContext|undefined;

async function boot(){
  root=fs.mkdtempSync(path.join(os.tmpdir(),'stelaxis-upload-'));
  dataDir=path.join(root,'data');
  const plugin=path.join(root,'plugins','upload');
  fs.mkdirSync(plugin,{recursive:true});
  fs.writeFileSync(path.join(plugin,'stelaxis.plugin.json'),JSON.stringify({
    id,name:'Archive fixture',version:'1.0.0',apiVersion:'3',category:'dataset',
    entry:{server:'server.mjs'},contributes:{group:'training'},permissions:['fs.datasets'],
  }));
  globals[fixtureKey]=studio;
  fs.writeFileSync(path.join(plugin,'server.mjs'),`
    export default {async activate(ctx){
      await globalThis[Symbol.for('stelaxis.test.binary-upload.studio')].activate(ctx);
      const buffer=req=>({body:{isBuffer:Buffer.isBuffer(req.body),size:req.body?.length,
        same:req.rawRequest.body===req.body}});
      ctx.registerRoute({method:'POST',path:'/small',handler:buffer});
      ctx.registerRoute({method:'POST',path:'/legacy',rawBody:true,handler:buffer});
      ctx.registerRoute({method:'POST',path:'/failure',binaryUpload:'staged',handler:()=>{throw new Error('fixture');}});
      ctx.registerRoute({method:'POST',path:'/inspect',binaryUpload:'staged',async handler(req){
        const data=req.upload;
        if(!data)return {status:400,body:{error:'Missing upload'}};
        const last=await data.read(data.size-1,1);
        let refusals=0;
        for(const [offset,count] of [[-1,1],[data.size,1],[0,128*1024+1]]){
          try{await data.read(offset,count);}catch{refusals++;}
        }
        return {body:{size:data.size,sha256:data.sha256,last:last[0],refusals,
          bounded:req.body===undefined&&req.rawRequest.body===undefined&&!('path' in data)&&!('filename' in data)}};
      }});
    }};
  `);
  ctx=await createStelaxisServer({rootDir:root,dataDir});
  await ctx.plugins.discoverAndLoadAll();
  expect(ctx.plugins.getPlugin(id)?.status).toBe('active');
  return ctx;
}

afterEach(async()=>{
  try{await ctx?.close();}
  finally{
    ctx=undefined;
    delete globals[fixtureKey];
    if(root&&path.dirname(fs.realpathSync.native(root))===fs.realpathSync.native(os.tmpdir())&&
       path.basename(root).startsWith('stelaxis-upload-'))fs.rmSync(root,{recursive:true,force:true,maxRetries:5});
    root='';
  }
});
const scratch=()=>fs.readdirSync(dataDir).filter(name=>name.startsWith('.plugin-upload-'));
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');

it('limits ordinary bodies, preserves explicit legacy Buffer routes, and cleans staged input on every outcome',async()=>{
  const {app}=await boot();
  const bytes=Buffer.alloc(4*1024**2+1,37),sha256=digest(bytes);
  const post=(route:string,payload:Buffer,extra:Record<string,string>={})=>app.inject({
    method:'POST',url:base+route,headers:{...headers,...extra},payload,
  });
  expect((await post('/small',Buffer.from('a'))).json()).toEqual({isBuffer:true,size:1,same:true});
  expect((await post('/small',bytes)).statusCode).toBe(413);
  expect((await post('/legacy',bytes)).json()).toEqual({isBuffer:true,size:bytes.length,same:true});
  const result=await post('/inspect',bytes,{'x-stelaxis-upload-sha256':sha256});
  expect(result.statusCode).toBe(200);
  expect(result.json()).toEqual({size:bytes.length,sha256,last:37,refusals:3,bounded:true});
  expect((await post('/inspect',Buffer.from('wrong'),{'x-stelaxis-upload-sha256':sha256})).statusCode).toBe(400);
  expect((await post('/inspect',Buffer.alloc(1),{'x-stelaxis-upload-sha256':'invalid'})).statusCode).toBe(400);
  expect((await post('/inspect',Buffer.alloc(0))).statusCode).toBe(400);
  expect((await post('/failure',Buffer.from('fixture'))).statusCode).toBe(500);
  expect((await post('/inspect?runId=legacy%3A1',Buffer.from('fixture'))).statusCode).toBe(409);
  expect(scratch()).toEqual([]);
},60000);

it('keeps percent signs and literal escape sequences distinct from spaces across the HTTP boundary',async()=>{
  const {app}=await boot();
  const names=['色块 100%','图形%20样例','图形 样例','森林 #2+夏'];
  const folder=(name:string)=>path.join(dataDir,'datasets',name);
  const route=(name:string)=>base+'/datasets/'+encodeURIComponent(name);
  for(const name of names){
    fs.mkdirSync(folder(name),{recursive:true});
    fs.writeFileSync(path.join(folder(name),'tile.png'),image);
    fs.writeFileSync(path.join(folder(name),'tile.txt'),name);
  }
  for(const name of names){
    const url=route(name);
    const response=await app.inject({method:'GET',url:url+'?limit=100',headers:{host:headers.host}});
    expect(response.statusCode).toBe(200);
    const detail=response.json<{dataset:{id:string};page:{items:Array<{caption:string;revision:string}>}}>();
    expect(detail.dataset.id).toBe(name);
    const row=detail.page.items[0]!;
    expect(row.caption).toBe(name);
    if(name==='图形%20样例'){
      const result=await app.inject({method:'PUT',url:url+'/items/tile.png/caption',headers:{host:headers.host},
        payload:{caption:'先选中的图',revision:row.revision}});
      expect(result.statusCode).toBe(200);
    }
  }
  for(const name of names){
    expect(fs.readFileSync(path.join(folder(name),'tile.txt'),'utf8')).toBe(name==='图形%20样例'?'先选中的图':name);
  }
  const invalid=await app.inject({method:'GET',url:route('　图形 样例'),headers:{host:headers.host}});
  expect(invalid.statusCode).toBe(400);
  expect(invalid.json()).toMatchObject({code:'INVALID_ALBUM_ID'});
},30000);

function tarGz(name:string,bytes:Buffer){
  const header=Buffer.alloc(512);
  header.write(name);header.write('0000600',100);header.write(bytes.length.toString(8).padStart(11,'0'),124);
  header.write('00000000000',136);header.fill(32,148,156);header.write('0',156);header.write('ustar',257);
  const sum=header.reduce((acc,value)=>acc+value,0);
  header.write(sum.toString(8).padStart(6,'0')+'\0 ',148);
  return gzipSync(Buffer.concat([header,bytes,Buffer.alloc((512-bytes.length%512)%512),Buffer.alloc(1024)]));
}

it('imports nested ZIP, flat alias and TAR.GZ through actual dataset routes and rejects forged descriptors and CRC',async()=>{
  const {app}=await boot();
  const datasets=path.join(dataDir,'datasets');
  const post=(route:string,payload:Buffer,type:string)=>app.inject({
    method:'POST',url:base+route,headers:{...headers,'content-type':type},payload,
  });
  const child=zip({'frame.png':image,'frame.txt':Buffer.from('red'),'notes.bin':randomBytes(190*1024)});
  const preview=await post('/datasets/import-preview?filename=nested.zip',zip({'child.zip':child}),'application/x-zip-compressed');
  expect(preview.statusCode).toBe(200);
  expect(scratch()).toEqual([]);
  const commit=await app.inject({method:'POST',url:base+'/datasets/import-preview/'+preview.json().id+'/commit',
    headers:{host:headers.host},payload:{mode:'single',name:'nested'}});
  expect(commit.statusCode).toBe(200);
  expect(fs.readFileSync(path.join(datasets,'nested','frame.png'))).toEqual(image);
  const flat=zip({'item.png':image});
  expect((await post('/datasets/import-zip?filename=flat.zip',flat,'application/zip')).statusCode).toBe(200);
  expect(fs.readFileSync(path.join(datasets,'flat','item.png'))).toEqual(image);
  const sample=tarGz('item.png',image);
  expect((await post('/import-zip?filename=clip.tar.gz',sample,'application/octet-stream')).statusCode).toBe(200);
  expect(fs.readFileSync(path.join(datasets,'clip','item.png'))).toEqual(image);
  const bad=Buffer.from(flat),central=bad.indexOf(Buffer.from([0x50,0x4b,0x01,0x02]));
  expect(central).toBeGreaterThan(0);
  bad.writeUInt32LE((bad.readUInt32LE(central+16)^1)>>>0,central+16);
  expect((await post('/datasets/import-preview?filename=broken.zip',bad,'application/zip')).statusCode).toBe(400);
  const forged=await app.inject({method:'POST',url:base+'/import-zip?filename=forged.zip',
    headers:{host:headers.host},payload:{path:'untrusted.zip',size:32,sha256:'0'.repeat(64),read:{}}});
  expect(forged.statusCode).toBe(400);
  expect(scratch()).toEqual([]);
  expect(fs.readdirSync(datasets).sort()).toEqual(['clip','flat','nested']);
},60000);

it('rejects oversized headers and chunked streams, then removes a partially received file on disconnect or retirement',async()=>{
  const {app,plugins}=await boot();
  await app.listen({host:'127.0.0.1',port:0});
  const address=app.server.address();
  if(!address||typeof address==='string')throw new Error('Missing loopback address');
  const requests:ClientRequest[]=[];
  function open(route:string,length?:number){
    let req!:ClientRequest;
    const response=new Promise<number>(resolve=>{
      req=request({host:'127.0.0.1',port:address.port,method:'POST',path:base+route,
        headers:{...headers,...(length?{'content-length':String(length)}:{'transfer-encoding':'chunked'})}},
        res=>{res.resume();res.on('end',()=>resolve(res.statusCode??0));});
      req.on('error',()=>resolve(0));
    });
    requests.push(req);
    return {req,response};
  }
  const partial=()=>scratch().some(dir=>{
    const filename=path.join(dataDir,dir,'archive.part');
    return (fs.statSync(filename,{throwIfNoEntry:false})?.size??0)>0;
  });
  const wait={timeout:10000,interval:40};
  try{
    const over=open('/inspect',512*1024**2+1);
    over.req.flushHeaders();
    expect(await over.response).toBe(413);
    const chunks=open('/small');
    for(let i=0;i<65;i++)chunks.req.write(Buffer.alloc(64*1024));
    chunks.req.end();
    expect(await chunks.response).toBe(413);
    expect(scratch()).toEqual([]);
    const cancelled=open('/inspect');
    cancelled.req.write(Buffer.alloc(64*1024));
    await expect.poll(partial,wait).toBe(true);
    cancelled.req.destroy();
    await expect.poll(scratch,wait).toEqual([]);
    const retired=open('/inspect');
    retired.req.write(Buffer.alloc(64*1024));
    await expect.poll(partial,wait).toBe(true);
    await plugins.disablePlugin(id);
    expect(await retired.response).toBe(409);
    await expect.poll(scratch,wait).toEqual([]);
  }finally{for(const req of requests)req.destroy();}
},60000);
