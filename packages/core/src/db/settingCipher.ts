import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

const marker='sx3:aes-gcm:';
const vaults=new WeakMap<DatabaseSync,(create:boolean)=>Buffer>();
const aad=(scope:string,key:string)=>Buffer.from(JSON.stringify(['stelaxis-settings-v3',scope,key]));

function access(db:DatabaseSync,create:boolean){
  const get=vaults.get(db);
  if(!get)throw new Error('密钥存储未初始化');
  return get(create);
}

export function protect(db:DatabaseSync,scope:string,key:string,json:string,secret:number){
  if(!secret)return json;
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',access(db,true),iv);
  cipher.setAAD(aad(scope,key));
  const bytes=Buffer.concat([cipher.update(json,'utf8'),cipher.final()]);
  return marker+Buffer.concat([iv,cipher.getAuthTag(),bytes]).toString('base64');
}

export function reveal(db:DatabaseSync,scope:string,key:string,stored:string){
  if(!stored.startsWith(marker))return stored;
  try{
    const packed=Buffer.from(stored.slice(marker.length),'base64');
    if(packed.length<29||packed.toString('base64')!==stored.slice(marker.length))throw new Error();
    const cipher=createDecipheriv('aes-256-gcm',access(db,false),packed.subarray(0,12));
    cipher.setAAD(aad(scope,key));
    cipher.setAuthTag(packed.subarray(12,28));
    return Buffer.concat([cipher.update(packed.subarray(28)),cipher.final()]).toString('utf8');
  }catch{throw new Error('无法读取加密设置，请检查此数据目录配套的密钥文件');}
}

const hasEncryptedSettings = (db: DatabaseSync) =>
  !!db.prepare("SELECT 1 FROM settings WHERE is_secret=1 AND value_json LIKE 'sx3:aes-gcm:%' LIMIT 1").get();

// Node's permission model requires a FileHandle for sync(). Prepare it while the
// new connection owns the schema write transaction, before any secret can be saved.
export async function prepareSettingsKey(db: DatabaseSync, location: string) {
  const file = location + '.key';
  if (location === ':memory:' || fs.existsSync(file) || hasEncryptedSettings(db)) return;
  const handle = await fs.promises.open(file, 'wx', 0o600);
  let created: fs.BigIntStats | undefined;
  try {
    try {
      created = await handle.stat({ bigint: true });
      await handle.writeFile(randomBytes(32));
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (failure) {
    // Never remove a pre-existing or replaced key, including a link at the same path.
    const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (created?.ino && current?.isFile() && !current.isSymbolicLink() && current.nlink === 1n &&
        current.dev === created.dev && current.ino === created.ino) fs.unlinkSync(file);
    throw failure;
  }
}

export function bindSettingsCipher(db:DatabaseSync,location:string){
  let master:Buffer|undefined;
  const file=location+'.key';
  vaults.set(db,(create)=>{
    if(master)return master;
    if(location===':memory:')return master=randomBytes(32);
    if(create&&!fs.existsSync(file)){
      if(hasEncryptedSettings(db))throw new Error('密钥缺失，已停止保存');
      if(process.permission)throw new Error('密钥未准备就绪，已停止保存');
      fs.writeFileSync(file,randomBytes(32),{flag:'wx',mode:0o600,flush:true});
    }
    const meta=fs.lstatSync(file);
    if(!meta.isFile()||meta.isSymbolicLink()||meta.size!==32||meta.nlink!==1)throw new Error('密钥文件无效');
    return master=fs.readFileSync(file);
  });
  // Only upgrade rows in the current database, within the schema transaction.
  const prior=db.prepare("SELECT scope,key,value_json FROM settings WHERE is_secret=1 AND value_json NOT LIKE 'sx3:aes-gcm:%'")
    .all() as unknown as {scope:string;key:string;value_json:string}[];
  for(const row of prior){
    db.prepare('UPDATE settings SET value_json=? WHERE scope=? AND key=? AND is_secret=1')
      .run(protect(db,row.scope,row.key,row.value_json,1),row.scope,row.key);
  }
}
