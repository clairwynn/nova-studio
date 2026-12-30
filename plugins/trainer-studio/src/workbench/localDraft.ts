import type { Draft } from './state.js';

interface EncryptedDraft {
  key:CryptoKey;
  iv:Uint8Array<ArrayBuffer>;
  payload:ArrayBuffer;
  updatedAt:number;
}
function open() {
  return new Promise<IDBDatabase>((resolve,reject)=>{
    const req = indexedDB.open('stelaxis-training',1);
    req.onupgradeneeded = () => req.result.createObjectStore('drafts');
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('暂时无法打开本机草稿'));
    req.onsuccess = () => resolve(req.result);
  });
}
async function readOrPut(scope:string, next?:EncryptedDraft) {
  const db = await open();
  try {
    return await new Promise<EncryptedDraft|undefined>((resolve,reject)=>{
      const tx = db.transaction('drafts',next?'readwrite':'readonly');
      const store = tx.objectStore('drafts'), found = store.get(scope);
      let prior:EncryptedDraft|undefined;
      found.onsuccess = () => {
        prior = found.result;
        if (next && (!prior || prior.updatedAt < next.updatedAt)) store.put(next,scope);
      };
      tx.oncomplete = () => resolve(prior);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
const keys=new Map<string,Promise<CryptoKey>>();
const digests=new Map<string,string>();
function sessionKey(scope:string){
  const current=keys.get(scope);
  if(current)return current;
  const next=crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  keys.set(scope,next);
  void next.catch(()=>keys.delete(scope));
  return next;
}
const utf = (s:string) => new TextEncoder().encode(s);
async function contentDigest(draft:Draft):Promise<string> {
  const bytes = utf(JSON.stringify({mode:draft.mode,engine:draft.engine,script:draft.script}));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,'0')).join('');
}
export async function localDraft(scope:string) {
  const row = await readOrPut(scope);
  if (!row) return null;
  const plain = await crypto.subtle.decrypt({name:'AES-GCM',iv:row.iv,additionalData:utf(scope)},row.key,row.payload);
  const draft:Draft = JSON.parse(new TextDecoder().decode(plain));
  if (draft.updatedAt !== row.updatedAt || draft.engine?.config.mode!=='engine' || draft.script?.config.mode!=='script' ||
      !['engine','script'].includes(draft.mode)) throw new Error('本机草稿格式已更改');
  digests.set(scope, await contentDigest(draft));
  return draft;
}
export async function keepLocal(scope:string, draft:Draft) {
  const hash = await contentDigest(draft);
  if (digests.get(scope) === hash) return;
  const key = await sessionKey(scope);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const payload = await crypto.subtle.encrypt({ name:'AES-GCM',iv,additionalData:utf(scope) },key,utf(JSON.stringify(draft)));
  await readOrPut(scope,{key,iv,payload,updatedAt:draft.updatedAt});
  digests.set(scope, hash);
}
