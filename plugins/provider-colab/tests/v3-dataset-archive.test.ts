import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {expect,it} from 'vitest';
import {DATASET_ARCHIVE} from '../src/datasetArchive.js';

it('packages dataset companions without unrelated notes, credentials, removed or hidden directories',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sx-upload-')),root=path.join(dir,'图片 set');
  try{
    const files=['cat.jpg','cat.TXT','cat.caption','notes.txt','train.py','backup.json','a_src.png','a_tgt.png',
      'a.txt','_已移除/a.jpg','sub/_private/file.png','sub/x.webp','sub/x.txt','.private/y.bmp',
      'clip.webm','clip.webm.clip.json','loose.mp4.clip.json','source/11.jpg','target/11.jpg',
      'captions/11.txt','captions/unrelated.txt','_原图/old.png'];
    for(const key of files){
      const file=path.join(root,key);
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.writeFileSync(file,Buffer.from(key));
    }
    const pack=(ext:string)=>{
      const archive=path.join(dir,ext+'.tar');
      const opts={encoding:'utf8',windowsHide:true} as const;
      execFileSync('python',['-I','-B','-X','utf8','-c',DATASET_ARCHIVE,root,archive,ext],opts);
      return JSON.parse(execFileSync('python',['-I','-B','-X','utf8','-c',
        'import tarfile,json,sys;t=tarfile.open(sys.argv[1]);print(json.dumps(sorted(t.getnames())))',archive],opts)) as string[];
    };
    const media=['cat.jpg','a_src.png','a_tgt.png','sub/x.webp','clip.webm','clip.webm.clip.json','source/11.jpg','target/11.jpg'];
    expect(pack('txt')).toEqual([...media,'cat.txt','a.txt','sub/x.txt','captions/11.txt'].sort());
    expect(pack('caption')).toEqual([...media,'cat.caption'].sort());
    expect(()=>pack('txt')).toThrow();
  }finally{
    if(path.dirname(fs.realpathSync.native(dir))!==fs.realpathSync.native(os.tmpdir())||!path.basename(dir).startsWith('sx-upload-'))throw new Error('unexpected directory');
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:4});
  }
},60000);
