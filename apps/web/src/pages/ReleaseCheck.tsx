import React, {useRef, useState} from 'react';
import { Button } from '@stelaxis/ui';
import { apiFetch } from '../lib/api.js';
import { openExternalUrl } from '../lib/desktopBridge.js';

interface Release {
  version:string; newer:boolean; url:string;
  installer:{ name:string; size:number; sha256:string|null }|null;
}
type Reply = { ok:true; release:Release|null } | { ok:false; error:string };
// SHA-256 message schedule and round constants from FIPS 180-4.
const rounds = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const rotate = (word: number, count: number) => (word >>> count) | (word << (32 - count));

export async function hashInstaller(file: Pick<File, 'stream' | 'size'>): Promise<string> {
  const state: [number, number, number, number, number, number, number, number] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const words = new Uint32Array(64);
  function block(view: DataView, offset: number) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = words[i - 15]!, y = words[i - 2]!;
      const first = rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3);
      const second = rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10);
      words[i] = words[i - 16]! + first + words[i - 7]! + second;
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i++) {
      const choose = (e & f) ^ (~e & g);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const first = h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + choose + rounds[i]! + words[i]!;
      const second = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + majority;
      h = g; g = f; f = e; e = (d + first) >>> 0;
      d = c; c = b; b = a; a = (first + second) >>> 0;
    }
    [a, b, c, d, e, f, g, h].forEach((word, i) => { state[i] = (state[i]! + word) >>> 0; });
  }

  const tail = new Uint8Array(64);
  const tailView = new DataView(tail.buffer);
  let pending = 0, size = 0, sinceYield = 0;
  const reader = file.stream().getReader();
  let ended = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) { ended = true; break; }
      const bytes = chunk.value;
      size += bytes.length;
      if (size > file.size) throw new Error('文件长度在读取时发生变化');
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let offset = 0;
      if (pending) {
        offset = Math.min(64 - pending, bytes.length);
        tail.set(bytes.subarray(0, offset), pending);
        pending += offset;
        if (pending < 64) continue;
        block(tailView, 0);
      }
      while (offset + 64 <= bytes.length) {
        block(view, offset);
        offset += 64;
      }
      pending = bytes.length - offset;
      tail.set(bytes.subarray(offset), 0);
      sinceYield += bytes.length;
      if (sinceYield >= 4 * 1024 ** 2) {
        sinceYield = 0;
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
    }
  } finally {
    if (!ended) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  if (size !== file.size) throw new Error('文件长度在读取时发生变化');
  tail.fill(0, pending);
  tail[pending] = 0x80;
  if (pending >= 56) {
    block(tailView, 0);
    tail.fill(0);
  }
  tailView.setUint32(56, Math.floor(size / 2 ** 29));
  tailView.setUint32(60, size * 8);
  block(tailView, 0);
  return state.map(word => word.toString(16).padStart(8, '0')).join('');
}

export function ReleaseCheck() {
  const [release,report]=useState<Release>();
  const [message,set]=useState('');
  const [busy,wait]=useState(false);
  const [mismatch,fail]=useState(false);
  const chooser=useRef<HTMLInputElement>(null);
  const check=async()=>{
    wait(true);report(undefined);fail(false);set('正在读取 GitHub 发布页…');
    try {
      const result=await apiFetch<Reply>('/api/core/system/check-release',{ method:'POST', body:JSON.stringify({manual:true}) });
      if (!result.ok) { fail(true);set(result.error);return; }
      report(result.release??undefined);
      set(!result.release?'没有公开正式版':result.release.newer?'发现新版本':'没有更新的正式版');
    } catch { fail(true);set('暂时无法读取发布信息'); }
    finally { wait(false); }
  };
  const item=release?.installer;
  const verify=async(file:File)=>{
    if (!item?.sha256||busy) return;
    wait(true);set('正在本机计算文件摘要…');fail(false);
    try {
      if (file.size!==item.size) { fail(true);set('文件大小不符，请勿安装');return; }
      const same=await hashInstaller(file)===item.sha256;
      fail(!same);set(same?'SHA-256 与发布记录一致':'摘要不符，请勿安装');
    } catch (error) { fail(true);set(error instanceof Error ? error.message : '文件读取失败'); }
    finally { wait(false); }
  };
  return <section className="space-y-2 text-xs border-t pt-3" style={{borderColor:'var(--stelaxis-border)'}}>
    <div className="flex items-center gap-2 flex-wrap">
      <Button size="sm" disabled={busy} onClick={()=>void check()}>检查更新</Button>
      <span role="status" style={{color:mismatch?'var(--stelaxis-red)':'var(--stelaxis-text-secondary)'}}>
        {message||'手动查询 GitHub 正式版。候选版独立安装，安装包仅在本机核对。'}
      </span>
    </div>
    {release&&<>
      <div className="flex gap-3 flex-wrap items-center">
        <strong className="tabular-nums">v{release.version}</strong>
        <Button variant="ghost" size="sm" onClick={()=>void openExternalUrl(release.url).catch(()=>set('发布页未打开'))}>查看发布页</Button>
        {item?.sha256&&<Button size="sm" disabled={busy} onClick={()=>chooser.current?.click()}>核对安装包</Button>}
        <input hidden aria-label="选择安装包" ref={chooser} type="file" accept=".exe" onChange={event=>{
          const file=event.target.files?.[0];event.target.value='';if(file)void verify(file);
        }}/>
      </div>
      {item?<p className="break-all">{item.name} · {item.size.toLocaleString()} B</p>:<p>未找到唯一匹配的 x64 安装包</p>}
      {item&&<p className="break-all font-mono select-text" {...(item.sha256?{role:"button",tabIndex:0,"data-stelaxis-copy":item.sha256,"aria-label":"复制安装包摘要"}:{})}>{item.sha256?'SHA-256 '+item.sha256:'发布页未提供摘要，无法校验'}</p>}
    </>}
  </section>;
}
