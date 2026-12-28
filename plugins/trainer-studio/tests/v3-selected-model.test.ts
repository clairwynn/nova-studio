import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {expect,it} from 'vitest';
import type {StorageFavorite,VerifiedModelInventory} from '@stelaxis/plugin-sdk';
import {matchFavorite,verifyCopy} from '../src/v3/favorite.js';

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
