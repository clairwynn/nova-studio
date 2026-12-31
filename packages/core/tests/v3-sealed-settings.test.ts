import { expect,it,vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { prepareSettingsKey } from '../src/db/settingCipher.js';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { StelaxisDatabase } from '../src/db/database.js';

function removeSandbox(folder:string){
  if(path.dirname(fs.realpathSync.native(folder))!==fs.realpathSync.native(os.tmpdir())||!path.basename(folder).startsWith('stelaxis-sealed-'))throw new Error('sandbox');
  fs.rmSync(folder,{force:true,recursive:true,maxRetries:4});
}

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
    removeSandbox(folder);
  }
});

it('saves the first private draft and reopens it under desktop Node permissions without recreating a lost key', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-sealed-'));
  const file = path.join(folder, '草稿 07.db');
  const app = new URL('../dist/index.js', import.meta.url).href;
  const check = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    const { StelaxisDatabase } = await import(process.argv[1]);
    const file = process.argv[2];
    const scope = 'stelaxis.training-engine', slot = 'training-workbench-3';
    const draft = { mode: 'engine', datasets: [{id: '色块样例_07'}] };
    assert.ok(process.permission);
    await assert.rejects(StelaxisDatabase.open(file, { legacyDbPath: file + '.key' }), /重叠/);
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(file + '.key'), false);
    const first = await StelaxisDatabase.open(file);
    first.setSetting(scope, slot, draft, true);
    first.close();
    assert.equal(fs.statSync(file + '.key').size, 32);
    const again = await StelaxisDatabase.open(file);
    assert.deepEqual(again.getSetting(scope, slot), draft);
    again.close();
    fs.renameSync(file + '.key', file + '.key.bak');
    const missing = await StelaxisDatabase.open(file);
    assert.throws(() => missing.setSetting(scope, slot, draft, true), /密钥缺失/);
    assert.equal(fs.existsSync(file + '.key'), false);
    missing.close();
    console.log('draft-ok');
  `;
  try {
    const output = execFileSync(process.execPath, [
      '--permission', '--allow-worker', '--allow-fs-read=*', '--allow-fs-write=' + folder,
      '--input-type=module', '-e', check, app, file,
    ], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
    expect(output.trim()).toBe('draft-ok');
  } finally { removeSandbox(folder); }
}, 30_000);

it('rejects an incomplete first flush and leaves the next explicit open free to create a valid key', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-sealed-'));
  const file = path.join(folder, 'test.db');
  const box = new StelaxisDatabase(file);
  const open = fs.promises.open;
  const spy = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    vi.spyOn(handle, 'sync').mockRejectedValueOnce(new Error('fixture flush failed'));
    return handle;
  });
  try {
    await expect(prepareSettingsKey(box.db, file)).rejects.toThrow('fixture flush failed');
    expect(fs.existsSync(file + '.key')).toBe(false);
    await prepareSettingsKey(box.db, file);
    expect(fs.statSync(file + '.key').size).toBe(32);
    expect(spy).toHaveBeenCalledWith(file + '.key', 'wx', 0o600);
    box.setSetting('sample', 'draft', 'first', true);
    expect(box.getSetting('sample', 'draft')).toBe('first');
  } finally {
    spy.mockRestore();
    box.close();
    removeSandbox(folder);
  }
});
