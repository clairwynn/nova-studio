import React,{useEffect,useRef,useState} from 'react';
import {Button,Card,CardContent,Input,Modal,SegmentedControl} from '@stelaxis/ui';
import type {CachedModelEntry} from '@stelaxis/plugin-sdk';
import {errorText,size,type FleetApi,type Backup,type Instance} from './useInstances.js';
import {isComfyPluginAvailable} from './useComfyLinkedSelection.js';
import {HotInstall} from './HotInstall.js';
import {InstanceLogs} from './InstanceLogs.js';

type Dialog={kind:'stop';backup:Backup}|{kind:'disk';entries:CachedModelEntry[]}|{kind:'leave'|'retry'|'preset'};
const muted={color:'var(--stelaxis-text-secondary)'};
export function diskAdvice(free?:number|null){
  return free==null?undefined:free<4*1024**3?'var(--stelaxis-red)':free<10*1024**3?'var(--stelaxis-amber)':undefined;
}
function Metric({name,value,color}:{name:string;value:string;color?:string}){
  return <div className="py-3 px-4 rounded-2xl bg-[var(--stelaxis-surface-hover)]">
    <p className="text-xs" style={muted}>{name}</p>
    <strong className="block tabular-nums mt-1 text-base" style={{color}}>{value}</strong>
  </div>;
}
function summary(b?:Backup){
  if(!b)return '正在准备备份…';
  return b.dirtyWorkflows||b.dirtyNodes?'存在未备份云端变更 · '+b.dirtyWorkflows+' 个工作流，'+b.dirtyNodes+' 个节点':'工作流与节点清单已同步';
}
export function FleetPanel({api,item,reload,started}:{
  api:FleetApi;item:Instance;reload:()=>void;started:(r:{run:{id:string};localPort?:number})=>void;
}){
  const {host}=api;
  const {connection:c,backup:b,id,active}=item;
  const failed=item.status==='failed';
  const [tab,choose]=useState(failed||!active?'logs':'install'),[busy,setBusy]=useState(false);
  const [dialog,prompt]=useState<Dialog>();
  const [name,setName]=useState(''),[saved,setSaved]=useState('');
  const [error,fail]=useState('');
  const [now,setNow]=useState(Date.now());
  useEffect(()=>{
    if(!item.started||!active)return;
    const timer=setInterval(()=>setNow(Date.now()),1000);
    return ()=>clearInterval(timer);
  },[item.started,active]);
  const blocker=useRef(false);
  const base='/instances/'+id;
  async function action(fn:()=>Promise<void>){
    if(blocker.current)return;
    blocker.current=true;setBusy(true);fail('');
    try{await fn();reload();}
    catch(e){fail(errorText(e));}
    finally{blocker.current=false;setBusy(false);}
  }
  const perform=(fn:()=>Promise<void>)=>()=>void action(fn);
  const stop=(kind:string)=>perform(async()=>{
    await api.post(base+'/stop',{action:kind});prompt(undefined);
    host.toast('info',kind==='disconnect'?'已结束本机控制，云端会话保留':'已停卡');
  });
  const retry=perform(async()=>{
    const result=await api.post<{run:{id:string};localPort?:number}>(base+'/relaunch');
    started(result);prompt(undefined);
  });
  const disk=perform(async()=>{
    const {entries}=await api.post<{entries:CachedModelEntry[]}>(base+'/cleanup-disk');
    if(entries.length)prompt({kind:'disk',entries:entries.slice(0,80)});
    else host.toast('info','没有可安全清理的缓存');
  });
  const backup=perform(async()=>{
    const r=await api.post<{folder:string}>(base+'/backup');
    setSaved(r.folder);host.toast('success','已备份到本机',r.folder);
  });
  const preset=perform(async()=>{
    await api.post(base+'/preset',{name,id:'locked-'+crypto.randomUUID()});
    prompt(undefined);setName('');host.toast('success','已保存锁定预设');
  });
  const url=item.localUrl;
  const secs=item.started?Math.max(0,Math.floor((now-item.started)/1000)):null;
  const duration=secs===null?'未知':secs>=3600?Math.floor(secs/3600)+' 小时 '+Math.floor((secs%3600)/60)+' 分 '+secs%60+' 秒':Math.floor(secs/60)+' 分 '+secs%60+' 秒';
  const connected=!!c?.connected;
  const address=connected&&url&&/^http:\/\/127\.0\.0\.1:\d+$/.test(url)?url:undefined;
  const title=failed?'实例已中断':connected?'已连通':active?'重连中':'准备中';
  const titleColor=failed?'var(--stelaxis-red)':connected?'var(--stelaxis-green)':'var(--stelaxis-amber)';
  const section=[{value:'install',label:'热装资源'},{value:'backup',label:'双向备份'},{value:'logs',label:'日志'}];
  return <div className="max-w-4xl mx-auto space-y-4" data-testid="comfy-active" data-instance={item.id}>
    <Card elevated><CardContent className="space-y-4">
      <div className="flex flex-wrap items-center gap-3 justify-between">
        <div className="text-sm min-w-0">
          <div className="flex flex-wrap items-center gap-2"><i className="rounded-full h-2.5 w-2.5" style={{background:titleColor}}/>
            <b>{title}</b><span style={muted}>{String(item.hardware)} · {String(item.name)}</span></div>
          {address&&<div className="flex items-center gap-2 mt-1">
            <span className="font-mono select-all text-xs">{address}</span>
            <Button size="sm" variant="ghost" onClick={perform(async()=>{
              await navigator.clipboard.writeText(address);host.toast('success','已复制地址');
            })}>复制地址</Button></div>}
        </div>
        <div className="flex flex-wrap gap-2">
          {failed?<Button variant="primary" disabled={busy} onClick={()=>prompt({kind:'retry'})}>同配重新启动</Button>:<>
            <Button variant="primary" size="lg" disabled={!address||busy} onClick={perform(async()=>{
              if(address)await host.openExternal(address);
            })}>打开 ComfyUI</Button>
            {active&&!item.protected&&<Button variant="danger" disabled={busy} onClick={perform(async()=>{
              const checked=await api.post<Backup>(base+'/backup',{inspect:true});
              prompt({kind:'stop',backup:checked});
            })}>停卡</Button>}
          </>}
        </div>
      </div>
      {(!active||!connected||c?.lastError)&&<p className="text-sm break-all" role="status">
        {c?.lastError||item.message||'正在核对实例…'}</p>}
      {item.status==='awaiting_auth'&&item.authUrl&&<div className="flex gap-2">
        <Button variant="secondary" onClick={perform(()=>host.openExternal(item.authUrl!))}>打开授权页</Button>
        <Button disabled={busy} onClick={perform(async()=>{await api.post(base+'/confirm-drive');})}>已授权，继续挂载</Button>
      </div>}
      {active&&<>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <Metric value={size(c?.vram)+(c?.vramTotal!=null?' / '+size(c.vramTotal):'')} name="显存用量"/>
          <Metric value={size(c?.available)} name="云端磁盘剩余" color={diskAdvice(c?.available)}/>
          <Metric value={duration+' / '+(c?.spend==null?'未知':c.spend.toFixed(2))} name="已用时 / 已用 CU"/>
        </div>
        <div className="flex items-center gap-2 flex-wrap justify-between text-xs">
          <span style={muted}>{item.protected?'受保护的会话 · 保留云端进程':'会话由本实例独占'}</span>
          {isComfyPluginAvailable(host,'stelaxis.storage-cloud')&&
            <Button size="sm" variant="ghost" onClick={disk} disabled={busy}>清理未引用旧模型</Button>}
        </div>
      </>}
      {!failed&&<div className="flex flex-wrap gap-2 items-center justify-between">
        <span className="text-xs" style={muted}>{item.lock?'环境锁 '+String(item.lock).slice(0,12):'当前环境未锁定'}</span>
        <Button variant="ghost" size="sm" disabled={busy} onClick={()=>prompt({kind:'leave'})}>
          {active?'仅关闭本机转发':'取消部署并保留会话'}</Button>
      </div>}
      {error&&<p role="alert" className="text-xs break-all text-[var(--stelaxis-amber)]">{error}</p>}
    </CardContent></Card>
    {active&&<Card><CardContent className="space-y-3">
      <div className="flex flex-wrap gap-2 items-center justify-between">
        <h2 className="text-sm font-semibold">最近回传 · {b?.outputCount??0}</h2>
        {(!!b?.dirtyNodes||!!b?.dirtyWorkflows)&&<button style={{color:'var(--stelaxis-amber)'}}
          className="text-xs cursor-pointer" onClick={()=>choose('backup')}>{summary(b)}</button>}
      </div>
      {b?.recent.length?<div className="flex gap-3 overflow-x-auto pb-2">
        {b.recent.map(f=>{
          const src=host.apiBase+api.root+base+'/preview/'+f.sha256;
          const props={className:'h-28 w-36 object-cover rounded-xl'};
          return <button className="shrink-0 cursor-pointer w-36" key={f.local} title={'打开所在目录 · '+f.local}
            onClick={perform(async()=>{await api.post(base+'/open-folder',{hash:f.sha256});})}>
            {/\.(mp4|webm)$/i.test(f.name)?<video {...props} muted preload="metadata" src={src+'#t=0.1'}/>:
              <img {...props} loading="lazy" src={src} alt={f.local}/>}
            <p className="mt-1 truncate text-xs">{f.local}</p></button>;
        })}
      </div>:<p className="text-xs" style={muted}>成图和视频完成后会自动回传，校验通过后在这里显示。</p>}
    </CardContent></Card>}
    <Card><CardContent className="space-y-4">
      {active?<SegmentedControl value={tab} onChange={choose} options={section}/>:<b className="text-sm">日志</b>}
      {tab==='logs'||!active?<InstanceLogs api={api} id={id}/>:tab==='backup'?<div className="space-y-3">
        <p className="text-sm">{summary(b)}</p>
        <p className="text-xs break-all" style={muted}>{saved||'备份包含工作流 JSON 和节点版本清单，不含模型权重。'}</p>
        <div className="flex gap-2 flex-wrap">
          <Button onClick={backup} disabled={busy}>备份到本机</Button>
          {!!item.lock&&<Button variant="secondary" disabled={busy} onClick={()=>prompt({kind:'preset'})}>保存为环境预设</Button>}
        </div>
      </div>:<HotInstall api={api} id={id} updated={reload}/>}
    </CardContent></Card>
    {dialog&&<Modal open dangerous onClose={()=>prompt(undefined)} closeDisabled={busy}
      title={{stop:'确认停卡',disk:'清理未引用缓存',leave:'保留云端会话',retry:'同配重新启动',preset:'保存锁定预设'}[dialog.kind]}>
      <div className="space-y-4 text-sm">
        {dialog.kind==='stop'?<p>{summary(dialog.backup)}。停卡后会失去仅保存在本次会话里的文件。</p>:
          dialog.kind==='disk'?<div className="max-h-60 overflow-auto space-y-2">
            <p>确认前会再次核对引用和出图队列。移除的模型缓存和临时分片需重新下载。</p>
            {dialog.entries.map(e=><p className="text-xs break-all" key={e.key}>{e.location} · {size(e.sizeBytes)}</p>)}</div>:
          dialog.kind==='leave'?<p>停止本机管理和自动回传，云端将继续运行，可能继续计费。</p>:
          dialog.kind==='retry'?<p>将按上次配置申请新会话，可能产生算力费用。请先核实原会话状态。</p>:
            <Input value={name} placeholder="预设名称" onChange={e=>setName(e.target.value)} maxLength={80}/>}
        <div className="flex justify-end gap-2 flex-wrap">
          <Button variant="ghost" data-stelaxis-cancel disabled={busy} onClick={()=>prompt(undefined)}>取消</Button>
          {dialog.kind==='stop'?<>
            <Button variant="primary" disabled={busy} onClick={stop('backup')}>备份并停卡</Button>
            <Button variant="danger" disabled={busy} onClick={stop('discard')}>直接停卡</Button>
          </>:dialog.kind==='disk'?<Button variant="danger" disabled={busy} onClick={perform(async()=>{
            const result=await api.post<{removed:string[]}>(base+'/cleanup-disk',{keys:dialog.entries.map(e=>e.key)});
            host.toast('success','已清理 '+result.removed.length+' 项');prompt(undefined);
          })}>确认清理</Button>:dialog.kind==='leave'?<Button disabled={busy} onClick={stop('disconnect')}>结束本机管理</Button>:
            dialog.kind==='retry'?<Button disabled={busy} onClick={retry}>确认新建</Button>:
            <Button disabled={busy||!name.trim()} onClick={preset}>保存</Button>}
        </div>
      </div>
    </Modal>}
  </div>;
}
