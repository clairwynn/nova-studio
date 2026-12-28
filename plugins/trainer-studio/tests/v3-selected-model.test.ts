import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {expect,it} from 'vitest';
import type {StorageFavorite,VerifiedModelInventory} from '@stelaxis/plugin-sdk';
import {matchFavorite,verifyCopy} from '../src/v3/favorite.js';

import {checkOverrides} from '../src/v3/inputs.js';
import {modelLabel,modelReason,versionNotice,versions} from '../src/v3/modelVersions.js';

it('separates model variants, derivatives, unverified records and inference-only versions',()=>{
  expect(Object.keys(versions)).toEqual(['krea2','moss_image','anima']);
  expect(modelLabel('krea2','raw','finetune')).toBe('Krea 2 RAW · 同架构特调');
  expect(modelLabel('anima','aesthetic','merge')).toBe('Anima Aesthetic · 同架构合并');
  expect(modelLabel('moss_image','base','original')).toBe('MOSS Image Base · 原版');
  for(const [family,variant] of [['moss_image','sft'],['moss_image','fp16_healed'],['anima','aesthetic'],['anima','preview']] as const){
    expect(versionNotice(family,variant)?.fact).toContain(versions[family]![variant]);
  }
  expect(versionNotice('anima','base')).toBeUndefined();
  expect(modelReason('VARIANT_UNVERIFIED_CANNOT_DISTINGUISH_RAW_VS_TURBO')).toContain('无法区分');
  expect(modelReason('DISTILLED_TURBO_INFERENCE_ONLY')).toContain('仅供推理');
  expect(modelReason('NEEDS_DIRECTORY_VAE')).toContain('目录');
});

const sha=createHash('sha256').update('payload').digest('hex');
const origin:StorageFavorite={id:'verified',identity:'a'.repeat(64),name:'test',category:'base_model',
  asset:{role:'transformer',sourceType:'huggingface',repoOrUrl:'fixture/model',revision:'pinned',
    filename:'first.safetensors',targetSubdir:'',requiresAuth:false,sha256:sha}};

it('selects exactly one matching main weight and rejects a matching auxiliary component or duplicate',()=>{
  const file={localPath:'fixture',relative:'repo/transformer/a.safetensors',bytes:7,sha256:sha};
  const model:VerifiedModelInventory={modelPackId:'moss_image',family:'moss_image',variant:'base',derivative:'merge',
    artifactSha256:'a'.repeat(64),packSha256:'b'.repeat(64),roots:{repo:'repo'},files:[file]};
  expect(matchFavorite(origin,model)).toEqual(file);
  model.files=[{...file,relative:'repo/vae/model.safetensors'}];
  expect(()=>matchFavorite(origin,model)).toThrow(/不一致/);
  model.files=[file,{...file,relative:'repo/transformer/b.safetensors'}];
  expect(()=>matchFavorite(origin,model)).toThrow(/不一致/);
  expect(matchFavorite({...origin,asset:{...origin.asset,sha256:undefined}},model)).toBeUndefined();
});

it('binds the copied bytes before publishing and cannot replace a prior target',()=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'sx-origin-'));
  try {
    const input=path.join(root,'origin'),out=path.join(root,'target','model.safetensors');
    fs.mkdirSync(input);
    const file=path.join(input,'test.safetensors');
    const copy=()=>execFileSync(process.platform==='win32'?'python':'python3',['-I','-B','-c',verifyCopy,input,file,out,'7',sha],
      {stdio:['ignore','pipe','pipe'],encoding:'utf8',timeout:12000,windowsHide:true});
    fs.writeFileSync(file,'changed');
    expect(copy).toThrow();
    expect(fs.existsSync(out)).toBe(false);
    fs.writeFileSync(file,'payload');
    expect(copy().trim()).toBe('STELAXIS_SOURCE_VERIFIED:'+sha);
    fs.writeFileSync(file,'invalid');
    expect(copy).toThrow();
    expect(fs.readFileSync(out,'utf8')).toBe('payload');
    expect(fs.readdirSync(path.dirname(out))).toEqual(['model.safetensors']);
  }finally{
    if(path.dirname(fs.realpathSync.native(root))!==fs.realpathSync.native(os.tmpdir())||!path.basename(root).startsWith('sx-origin-'))throw new Error('unexpected test root');
    fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
  }
},30000);

it('requires the exact reviewed root and companion layout, including standalone shard indexes',()=>{
  const root=path.resolve(os.tmpdir(),'test-models','version-one');
  const item=(relative:string,localPath:string)=>({relative,localPath,bytes:7,sha256:sha});
  const model:VerifiedModelInventory={modelPackId:'anima',family:'anima',variant:'base',derivative:'finetune',
    artifactSha256:'a'.repeat(64),packSha256:'b'.repeat(64),roots:{repo:'repo'},
    files:[item('repo/transformer/a.safetensors',path.join(root,'transformer','a.safetensors')),
      item('repo/vae/config.json',path.join(root,'vae','config.json'))]};
  const repo=(p:string)=>checkOverrides({config:{modelOverridePath:p}},model);
  expect(()=>repo(root)).not.toThrow();
  expect(()=>repo(path.dirname(root))).toThrow(/不匹配/);
  expect(()=>repo(path.join(root,'transformer'))).toThrow(/不匹配/);
  const index=path.join(root,'model.safetensors.index.json');
  const vae=path.join(root,'vae');
  model.roots={transformer:'transformer/model.safetensors.index.json',vae:'vae'};
  model.files=[item('transformer/model.safetensors.index.json',index),
    item('transformer/a.safetensors',path.join(root,'a.safetensors')),
    item('vae/config.json',path.join(vae,'config.json'))];
  const check=(main:string, auxiliary:string)=>checkOverrides({config:{assets:[
    {role:'transformer',path:main},{role:'vae',path:auxiliary},
  ]}},model);
  expect(()=>check(index,vae)).not.toThrow();
  expect(()=>check(root,vae)).toThrow(/不匹配/);
  expect(()=>check(index,root)).toThrow(/不匹配/);
  expect(()=>check(path.join(root,'a.safetensors'),vae)).toThrow(/不匹配/);
});
