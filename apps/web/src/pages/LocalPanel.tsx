import React, {useState} from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Button, Card, CardContent, CardHeader, CardTitle, Skeleton, StatusDot } from '@stelaxis/ui';
import { apiFetch } from '../lib/api.js';
import { resolveSidebarGroups, type PluginsApiResponse } from '../lib/hostDiscovery.js';
import { getApiBase, openExternalUrl } from '../lib/desktopBridge.js';
import { ReleaseCheck } from './ReleaseCheck.js';

type Environment = {
  version:string; node:string; dataWritable:boolean; freeBytes:number|null;
  providerActive:boolean; providerPluginId?:string|null; wsl2:boolean|null; colabCli:boolean|null;
};
const api='/api/core/system';
const muted={color:'var(--stelaxis-text-secondary)'};

async function saveArchive() {
  const response=await fetch(getApiBase()+api+'/diagnostics',{
    method:'POST',headers:{'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(30_000),
  });
  if (!response.ok||!response.headers.get('content-type')?.startsWith('application/zip')) throw new Error('没有收到诊断包');
  const blob=await response.blob();
  if (!blob.size) throw new Error('诊断包为空');
  const href=URL.createObjectURL(blob);
  const anchor=document.createElement('a');
  anchor.href=href;
  anchor.download='Stelaxis-diagnostics-'+new Date().toISOString().slice(0,10)+'.zip';
  document.body.append(anchor);
  try { anchor.click(); }
  finally { anchor.remove(); setTimeout(()=>URL.revokeObjectURL(href),60_000); }
}

function Tools({env,compact}:{env:Environment;compact:boolean}){
  const tool=(name:string,value:boolean|null)=>{
    const text=!env.providerActive?'未启用':value===null?'未确认':value?'可用':'未检测到';
    return <StatusDot tone={value?'active':value===false?'warning':'idle'} label={name+' '+text}/>;
  };
  const free=env.freeBytes===null?'空间未知':(env.freeBytes/1024**3).toFixed(1)+' GiB 可用';
  return <div className={'flex items-center flex-wrap text-xs tabular-nums '+(compact?'gap-x-4 gap-y-2':'gap-4')}>
    <span>Node {env.node}</span>
    <StatusDot tone={env.dataWritable?'active':'warning'} label={env.dataWritable?'数据目录可写':'数据目录不可写'}/>
    <span>{free}</span>
    {tool('WSL2',env.wsl2)}
    {tool('google-colab-cli',env.colabCli)}
  </div>;
}

type PanelProps = { compact?:boolean } & Partial<Pick<PluginsApiResponse, 'plugins' | 'navigation'>>;

export default function LocalPanel({compact=false,plugins=[],navigation}:PanelProps){
  const navigate=useNavigate();
  const query=useQuery({queryKey:['desktop-environment'],retry:false,staleTime:60_000,
    queryFn:({signal})=>apiFetch<Environment>(api,{signal})});
  const [exporting,busy]=useState(false);
  const [notice,notify]=useState('');
  const env=query.data;
  const providerNav=env?.providerActive&&env.providerPluginId
    ? resolveSidebarGroups(plugins,navigation).flatMap(group=>group.items)
        .find(item=>item.category==='compute-provider'&&item.pluginId===env.providerPluginId)
    : undefined;
  const refresh=<Button size="sm" variant="ghost" disabled={query.isFetching}
    onClick={()=>void query.refetch()}>{query.isError?'重试':'重新检查'}</Button>;
  const contents=env?<Tools env={env} compact={compact}/>:query.isError?
    <span className="text-xs" role="alert">暂时无法确认本机环境</span>:<Skeleton lines={1} label="检查本机环境"/>;
  if(compact)return <details className="rounded-xl border py-2 px-4" style={{borderColor:'var(--stelaxis-border)'}}
    open={!!env&&(!env.dataWritable||env.wsl2===false||env.colabCli===false)}>
    <summary className="cursor-pointer text-xs" style={muted}>本机环境</summary>
    <div className="flex justify-between gap-3 flex-wrap mt-3 items-center">
      {contents}
      {query.isError?refresh:<Button size="sm" variant="ghost" onClick={()=>void navigate('/settings')}>查看配置</Button>}
    </div>
  </details>;
  const download=async()=>{
    if(exporting)return;
    busy(true);notify('');
    try { await saveArchive();notify('已请求保存诊断包'); }
    catch { notify('导出未完成，请检查本机服务'); }
    finally { busy(false); }
  };
  return <Card elevated>
    <CardHeader>
      <CardTitle>关于与诊断</CardTitle>
      <div className="flex flex-wrap items-center gap-2">
        {env&&<span className="text-xs tabular-nums" style={muted}>Stelaxis {env.version}</span>}{refresh}
      </div>
    </CardHeader>
    <CardContent className="space-y-4">
      {contents}
      {env&&<div className="flex flex-wrap gap-2 items-center text-xs">
        {env.providerActive&&env.wsl2!==true&&<Button size="sm" onClick={()=>void openExternalUrl(
          'https://learn.microsoft.com/zh-cn/windows/wsl/install').catch(()=>notify('未能打开安装说明'))}>WSL 安装说明</Button>}
        {(!env.providerActive||env.colabCli!==true)&&<Button size="sm" onClick={()=>void navigate(providerNav?.path??'/plugins?group=compute')}>
          {providerNav?'配置云端算力':'管理算力插件'}
        </Button>}
        {!env.dataWritable&&<span>请检查本机数据目录的写入权限。</span>}
      </div>}
      <div className="flex gap-3 flex-wrap items-center">
        <Button size="sm" disabled={exporting} onClick={()=>void download()}>{exporting?'生成中…':'导出诊断包'}</Button>
        <span className="text-xs flex-1 min-w-40" style={muted}>包含系统版本、环境、插件状态和最近 100 条脱敏事件。不含账号、路径与日志原文。</span>
      </div>
      {notice&&<p role="status" className="text-xs" style={muted}>{notice}</p>}
      <ReleaseCheck/>
    </CardContent>
  </Card>;
}
