import { expect,it } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { StelaxisDatabase } from '../src/db/database.js';

it('protects credentials on disk, reopens them and rejects row substitution or lost keys',()=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'stelaxis-sealed-'));
  const file=path.join(folder,'app.db');
  const secret='test credential '+Date.now();
  let box=new StelaxisDatabase(file);
  try{
    box.setSetting('core','hfToken',secret,true);
    box.applyScopeSettingsPatch('sample',{x:secret,y:secret},new Set(['x','y']));
    const raw=(k:string)=>(box.db.prepare('SELECT value_json FROM settings WHERE scope=? AND key=?').get('sample',k) as {value_json:string}).value_json;
    const x=raw('x');
    expect(x).not.toContain(secret);
    expect(raw('y')).not.toBe(x);
    expect(box.getScopeSettings('sample',true)).toEqual({x:'__REDACTED__',y:'__REDACTED__'});
    box.close();
    expect(fs.readFileSync(file).includes(secret)).toBe(false);
    box=new StelaxisDatabase(file);
    expect(box.getSetting('core','hfToken')).toBe(secret);
    box.db.prepare('UPDATE settings SET value_json=? WHERE scope=? AND key=?').run(x,'sample','y');
    expect(()=>box.getSetting('sample','y')).toThrow(/加密/);
    box.close();
    fs.renameSync(file+'.key',file+'.key.bak');
    box=new StelaxisDatabase(file);
    expect(()=>box.getSetting('sample','x')).toThrow(/加密/);
    expect(()=>box.setSetting('sample','z','another',true)).toThrow(/密钥缺失/);
    expect(fs.existsSync(file+'.key')).toBe(false);
  }finally{
    box.close();
    if(path.dirname(fs.realpathSync.native(folder))!==fs.realpathSync.native(os.tmpdir())||!path.basename(folder).startsWith('stelaxis-sealed-'))throw new Error('sandbox');
    fs.rmSync(folder,{force:true,recursive:true,maxRetries:4});
  }
});
