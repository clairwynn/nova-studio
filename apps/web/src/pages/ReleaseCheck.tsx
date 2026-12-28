import React, {useRef, useState} from 'react';
import { Button } from '@stelaxis/ui';
import { apiFetch } from '../lib/api.js';
import { openExternalUrl } from '../lib/desktopBridge.js';

interface Release {
  version:string; newer:boolean; url:string;
  installer:{ name:string; size:number; sha256:string|null }|null;
}
type Reply = { ok:true; release:Release|null } | { ok:false; error:string };
const hashFile = async (file:File) => {
  if (file.size > 320 * 1024 ** 2) throw new Error('文件超过本机内存校验范围');
  const digest = await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
  return [...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,'0')).join('');
};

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
      const same=await hashFile(file)===item.sha256;
      fail(!same);set(same?'SHA-256 与发布记录一致':'摘要不符，请勿安装');
    } catch (error) { fail(true);set(error instanceof Error ? error.message : '文件读取失败'); }
    finally { wait(false); }
  };
  return <section className="space-y-2 text-xs border-t pt-3" style={{borderColor:'var(--stelaxis-border)'}}>
    <div className="flex items-center gap-2 flex-wrap">
      <Button size="sm" disabled={busy} onClick={()=>void check()}>检查更新</Button>
      <span role="status" style={{color:mismatch?'var(--stelaxis-red)':'var(--stelaxis-text-secondary)'}}>
        {message||'手动读取 GitHub 发布页，安装包在本机核对。'}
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
