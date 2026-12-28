import React,{ useEffect, useState } from 'react';
import { Cpu, RefreshCw, ShieldCheck } from 'lucide-react';
import { Badge, Button, Input, Select, StatusDot, Switch, Tabs } from '@stelaxis/ui';
import { Area, Group, border, quiet } from './Controls.js';
import { failure, isProtected, post, studio, type Form, type Hardware, type Host } from './state.js';

export function useHardware(host:Host,providerId:string,enabled:boolean){
  const [result,set]=useState<{providerId:string;info:Hardware}>();
  const [request,refresh]=useState(0);
  const [error,report]=useState('');
  const [busy,wait]=useState(false);
  useEffect(()=>{
    if(!enabled||!providerId){set(undefined);return;}
    const handle=new AbortController();
    let sequence=0,loading=false;
    const load=async(force:boolean)=>{
      if(loading)return;
      loading=true;
      const version=++sequence;
      wait(true);report('');
      try{
        const info=await host.fetchJson<Hardware>(studio+'/v3/hardware',{...post({providerId,refresh:force}),signal:handle.signal});
        if(!handle.signal.aborted&&version===sequence)set({providerId,info});
      }catch(e){
        if(!handle.signal.aborted&&version===sequence){report(failure(e));set(undefined);}
      }finally{loading=false;if(!handle.signal.aborted&&version===sequence)wait(false);}
    };
    void load(request>0);
    const stop=host.subscribe(evt=>{if(evt.type==='compute.changed'&&evt.providerId===providerId)void load(false);});
    return ()=>{handle.abort();stop();};
  },[enabled,host,providerId,request]);
  return { info:result?.providerId===providerId?result.info:undefined,busy,error,refresh:()=>refresh(n=>n+1) };
}
export type DeviceState=ReturnType<typeof useHardware>;
export function hardwareIssue(form:Form,device:DeviceState){
  const settings=form.sheet.settings, info=device.info;
  if(!form.catalog.providers.some(p=>p.id===settings.providerId))return '请选择可用的算力插件';
  if(device.busy)return '正在读取算力状态';
  if(!info?.usable)return device.error||info?.message||'无法确认算力状态';
  if(info.stale)return '账号余额已过期';
  if(info.balance===null)return '账号余额未知';
  if(info.balance<=0)return '余额为零，无法分配算力';
  if(settings.reuseSession){
    const s=info.sessions.find(item=>item.id===settings.reuseSession);
    if(!s||s.blocked||s.hardware!==settings.hardware)return '所选会话已变化或被占用';
    if(settings.minVramMib&&(!s.vram||s.vram<settings.minVramMib))return '所选会话无法满足最小显存';
  }
  return '';
}
const limits=[0,22528,40960,76800].map(n=>({value:String(n),label:n?(n/1024)+'G':'不限'}));
export function HardwareStep({form,device,resuming=false}:{form:Form;device:DeviceState;resuming?:boolean}){
  const {catalog,sheet:{settings:s},options:set}=form;
  const provider=catalog.providers.find(p=>p.id===s.providerId);
  const h=device.info;
  const live=h?.sessions.find(item=>item.id===s.reuseSession);
  const protect=isProtected(s.hardware)||isProtected(live?.gpuName??'');
  const block=protect||!!s.reuseSession||resuming;
  const charged=h?.stale?'已过期':h?.balance==null?'未知':h.balance.toFixed(2)+' CU';
  return <div className="space-y-4">
    <Group title="算力与显卡" action={<div className="flex items-center gap-3">
      <StatusDot tone={h?.usable?'active':'idle'} label={h?.usable?'已连接':'未就绪'}/>
      <span style={quiet} className="text-xs">余额 {charged}</span>
      <Button size="sm" variant="ghost" disabled={device.busy||!provider} onClick={device.refresh}><RefreshCw size={14}/>刷新</Button>
    </div>}>
      {(!provider||catalog.providers.length>1)&&<Area title="算力插件">
        <Select aria-label="算力插件" disabled={resuming} value={s.providerId} onChange={e=>set({
          providerId:e.target.value,reuseSession:undefined,expectedAccountId:undefined,useDrive:false,autoStopOnFinish:false,
        })}>
          <option value="">请选择插件</option>{catalog.providers.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
        </Select>
      </Area>}
      {!catalog.providers.length?<p>尚未启用算力插件</p>:<div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(108px,1fr))]">
        {provider?.tiers.map(tier=>{
          const current=s.hardware===tier;
          return <button key={tier} type="button" aria-pressed={current} aria-label={tier}
            className="flex flex-col items-start gap-3 rounded-xl p-4 border transition-colors"
            onClick={()=>set({hardware:tier,reuseSession:undefined,autoStopOnFinish:false})}
            style={{background:current?'var(--stelaxis-accent-soft)':'var(--stelaxis-surface)',
              color:current?'var(--stelaxis-accent)':'var(--stelaxis-text)',borderColor:current?'var(--stelaxis-accent)':'var(--stelaxis-border)'}}>
            {isProtected(tier)?<ShieldCheck size={19}/>:<Cpu size={19}/>}
            <span className="flex gap-1 items-center flex-wrap"><strong className="text-base">{tier}</strong>
              {isProtected(tier)&&<span className="text-xs">受保护</span>}
            </span>
          </button>;
        })}
      </div>}
      <Area title="复用已有会话">
        <Select aria-label="复用已有会话" value={s.reuseSession??''} onChange={e=>{
          const session=h?.sessions.find(item=>item.id===e.target.value&&!item.blocked);
          set({reuseSession:session?.id,hardware:session?.hardware??s.hardware,autoStopOnFinish:false});
        }}>
          <option value="">新建会话</option>
          {s.reuseSession&&!live&&<option disabled value={s.reuseSession}>所选会话不可用</option>}
          {h?.sessions.map(item=><option value={item.id} key={item.id} disabled={item.blocked}>
            {item.name} · {item.gpuName||item.hardware}{item.vram?' · '+(item.vram/1024).toFixed(1)+' GB':''}
            {item.lock?' · 占用中 '+item.lock:item.blocked?' · 不可复用':''}
          </option>)}
        </Select>
      </Area>
      <div className="flex justify-between items-center gap-2 flex-wrap">
        <span>最小显存</span><Tabs options={limits} value={String(s.minVramMib)} onChange={n=>set({minVramMib:Number(n)})}/>
      </div>
      {(device.error||h?.message)&&<p role="status" className="text-xs" style={quiet}>{device.error||h?.message}</p>}
    </Group>
    <Group title="会话选项">
      <div className="flex justify-between gap-3 items-center">
        <div className="flex items-center gap-2 flex-wrap">完训自动停卡
          {block&&<Badge>{protect?'受保护':resuming?'恢复任务保留会话':'复用会话不自动停'}</Badge>}
        </div>
        <Switch ariaLabel="完训自动停卡" checked={!block&&s.autoStopOnFinish} disabled={block} onChange={v=>set({autoStopOnFinish:v})}/>
      </div>
      {form.mode==='engine'&&!resuming&&<div className="flex items-center justify-between gap-3 border-t pt-4" style={border}>
        <div>补齐运行依赖<p className="text-xs mt-1" style={quiet}>仅在所选会话创建独立环境，需要联网。</p></div>
        <Switch ariaLabel="补齐运行依赖" checked={s.prepareEnv} onChange={v=>set({prepareEnv:v})}/>
      </div>}
      {catalog.storage&&!resuming&&<>
        <div className="border-t pt-4 flex items-center gap-2 justify-between" style={border}>
          启用缓存<Switch ariaLabel="启用缓存" checked={s.cache} onChange={v=>set({cache:v})}/></div>
        <div className="flex items-center gap-2 justify-between">
          <div>镜像源<p className="text-xs mt-1" style={quiet}>只对支持镜像的公开下载生效，本机文件直接传输。</p></div>
          <Switch ariaLabel="镜像源" checked={s.mirror} onChange={v=>set({mirror:v})}/></div>
        {catalog.drive&&provider?.mount&&<>
          <div className="flex items-center gap-2 justify-between">备份至云盘
            <Switch ariaLabel="备份至云盘" checked={s.useDrive} onChange={v=>set({useDrive:v})}/></div>
          {s.useDrive&&<Area title="备份子目录"><Input aria-label="备份子目录" value={s.driveSubdir} onChange={e=>set({driveSubdir:e.target.value})}/></Area>}
        </>}
      </>}
    </Group>
  </div>;
}
