import React,{ useEffect, useRef, useState } from 'react';
import { Cpu, RefreshCw, ShieldCheck } from 'lucide-react';
import { Badge, Button, Input, Modal, Select, StatusDot, Switch, Tabs } from '@stelaxis/ui';
import { Area, Group, border, quiet, red } from './Controls.js';
import { estimatedVram, tierVram } from './VramBudgetBar.js';
import { canToggleFallback, currentProvider, fallbackChoices } from './fallbackChoices.js';
import { effectiveMinimum, primaryCapacityGb, requiresNativeBf16, t4PrecisionIssue } from '../fallbackLimits.js';
import { failure, isProtected, post, studio, type Form, type Hardware, type Host } from './state.js';
import type { GpuTier } from '@stelaxis/plugin-sdk';

export function useHardware(host:Host,providerId:string,enabled:boolean){
  const [result,set]=useState<{providerId:string;info:Hardware}>();
  const [request,refresh]=useState(0);
  const [error,report]=useState('');
  const [busy,wait]=useState(false);
  const pendingRefreshRef=useRef(false);
  useEffect(()=>{
    pendingRefreshRef.current=false;
    if(!enabled||!providerId){set(undefined);wait(false);report('');return;}
    const handle=new AbortController();
    let loading=false;
    const load=async(force:boolean)=>{
      if(loading){pendingRefreshRef.current=true;return;}
      loading=true;wait(true);report('');
      try{
        const info=await host.fetchJson<Hardware>(studio+'/v3/hardware',{...post({providerId,refresh:force}),signal:handle.signal});
        if(!handle.signal.aborted)set({providerId,info});
      }catch(e){
        if(!handle.signal.aborted){report(failure(e));set(undefined);}
      }finally{
        loading=false;
        if(!handle.signal.aborted){
          if(pendingRefreshRef.current){pendingRefreshRef.current=false;void load(false);}
          else wait(false);
        }
      }
    };
    void load(request>0);
    const stop=host.subscribe(evt=>{
      if(evt.type==='compute.changed'&&(!evt.providerId||evt.providerId===providerId)||evt.type==='plugin.changed')void load(false);
    });
    return ()=>{pendingRefreshRef.current=false;handle.abort();stop();};
  },[enabled,host,providerId,request]);
  return { info:result?.providerId===providerId?result.info:undefined,busy,error,refresh:()=>refresh(n=>n+1) };
}
export type DeviceState=ReturnType<typeof useHardware>;
const drivePath=/^[\p{L}\p{N}_-][\p{L}\p{N} _.-]{0,79}$/u;
export function hardwareIssue(form:Form,device:DeviceState){
  const settings=form.sheet.settings, info=device.info;
  const provider=currentProvider(form,info);
  if(!provider||!provider.tiers.includes(settings.hardware))return '请选择可用的算力插件与档位';
  if(settings.hardware==='T4'&&requiresNativeBf16(form.mode,form.validation?.config??form.sheet.config))return t4PrecisionIssue;
  const min=effectiveMinimum(settings.hardware,settings.minVramMib,!!settings.reuseSession,provider.defaultMinVramMib);
  const capacity=primaryCapacityGb(settings.hardware,tierVram[settings.hardware]??0,min,provider.largerTierVramMib);
  if(!settings.reuseSession&&min>0&&(!capacity||min>capacity*1024))return '最小显存超过所选档位容量';
  if(settings.useDrive&&form.catalog.drive&&provider.mount&&!drivePath.test(settings.driveSubdir))return '云盘备份位置不可用';
  if(device.busy)return '正在读取算力状态';
  if(!info?.usable)return device.error||info?.message||'无法确认算力状态';
  if(info.stale)return '账号余额已过期，请刷新';
  if(info.balance===null)return '账号余额未知，请刷新或核对账号';
  if(info.balance<=0)return '余额为零，无法分配算力';
  if(settings.reuseSession){
    const s=info.sessions.find(item=>item.id===settings.reuseSession);
    if(!s||s.blocked||s.hardware!==settings.hardware)return s?.blockedReason||(s?.lock?'被任务 '+s.lock+' 占用':'所选会话已变化或被占用');
    if(settings.minVramMib&&(!s.vram||s.vram<settings.minVramMib))return '所选会话无法满足最小显存';
  }
  return '';
}
export function HardwareStep({form,device,resuming=false}:{form:Form;device:DeviceState;resuming?:boolean}){
  const {host,catalog,sheet:{config,settings:s},options:set}=form;
  const [confirm,ask]=useState<GpuTier>();
  const provider=currentProvider(form,device.info);
  const pack=catalog.packs.find(p=>p.id===config.modelPackId);
  const h=device.info, live=h?.sessions.find(item=>item.id===s.reuseSession);
  const estimate=estimatedVram(form);
  const protect=isProtected(s.hardware)||isProtected(live?.gpuName??'');
  const lockedSession=resuming&&Boolean(s.reuseSession&&(device.busy||live&&!live.blocked));
  const block=protect||!!s.reuseSession||resuming;
  const charged=h?.stale?'已过期':h?.balance==null?'未知':h.balance.toFixed(2)+' CU';
  const issue=hardwareIssue(form,device);
  const effectiveDrive=Boolean(catalog.storage&&catalog.drive&&provider?.mount&&s.useDrive);
  const effectiveCache=Boolean(catalog.storage&&s.cache);
  const accountLabel=[h?.accountName,h?.accountEmail].filter(Boolean).join(' · ')||h?.accountId||'未确认当前账号';
  const inherited=effectiveMinimum(s.hardware,0,!!s.reuseSession,provider?.defaultMinVramMib);
  const limits=[0,22528,40960,76800].map(n=>({value:String(n),label:n?(n/1024)+'G':inherited?'默认 '+inherited+' MiB':'不限'}));
  const bf16=requiresNativeBf16(form.mode,form.validation?.config??config);
  const candidates=s.reuseSession||protect?[]:fallbackChoices(provider,s.hardware,s.minVramMib);
  const eligibleFallbacks=candidates.filter(t=>t!=='T4'||!bf16);
  const belowMinimum=!provider||s.reuseSession||protect||!(s.minVramMib||inherited)?[]:
    fallbackChoices({...provider,defaultMinVramMib:0},s.hardware,0).filter(t=>!candidates.includes(t));
  const selectedFallbacks=eligibleFallbacks.filter(t=>(s.fallbackTiers??[]).includes(t));
  useEffect(()=>{
    if(resuming||form.disabled||device.busy||!h||s.reuseSession||!s.fallbackTiers?.length)return;
    if(selectedFallbacks.length<s.fallbackTiers.length)set({fallbackTiers:selectedFallbacks.length?selectedFallbacks:undefined});
  },[resuming,form.disabled,device.busy,h,s.reuseSession,s.minVramMib,s.fallbackTiers,inherited,bf16]);
  const choose=(tier:GpuTier)=>{set({hardware:tier,fallbackTiers:undefined,reuseSession:undefined,autoStopOnFinish:false});ask(undefined);};
  return <div className="space-y-4">
    <Group title="算力与显卡" action={<div className="flex items-center gap-3">
      <StatusDot tone={h?.usable?'active':'idle'} label={h?.usable?'已连接':'未就绪'}/>
      <span style={quiet} className="text-xs">余额 {charged}</span>
      <Button size="sm" variant="ghost" disabled={device.busy||!provider} onClick={device.refresh}><RefreshCw size={14}/>刷新</Button>
    </div>}>
      <div className="flex justify-between items-center gap-2 text-xs" style={quiet}>
        <span>{accountLabel}</span>
        <Button size="sm" variant="ghost" onClick={()=>host.navigate(provider?'/p/'+provider.id:'/plugins')}>云端算力 · 账号</Button>
      </div>
      {(!provider||catalog.providers.length>1)&&<Area title="算力插件">
        <Select aria-label="算力插件" disabled={resuming} value={s.providerId} onChange={e=>set({
          providerId:e.target.value,fallbackTiers:undefined,reuseSession:undefined,expectedAccountId:undefined,useDrive:false,autoStopOnFinish:false,
        })}>
          <option value="">请选择插件</option>{catalog.providers.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
        </Select>
      </Area>}
      {resuming&&<p className="text-xs" style={quiet}>续训沿用原算力插件和会话配置。原会话结束后可重新选择显卡。</p>}
      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(124px,1fr))]">
        {provider?.tiers.map(tier=>{
          const current=s.hardware===tier, nominal=tierVram[tier]??0;
          const chosen=current && live?.hardware===tier ? live : undefined;
          const min=effectiveMinimum(tier,s.minVramMib,!!chosen,provider.defaultMinVramMib);
          const capacity=chosen?.vram?chosen.vram/1024:primaryCapacityGb(tier,nominal,min,provider.largerTierVramMib);
          const larger=capacity>nominal;
          const price=chosen ? chosen.rate : larger?h?.largerRates?.[tier]?.rate:h?.rates?.[tier];
          const source=chosen ? chosen.rateSource : larger?h?.largerRates?.[tier]?.rateSource:h?.rateSources?.[tier];
          return <div key={tier} className={'relative flex flex-col items-start gap-2 rounded-xl p-4 border transition-colors'+(lockedSession&&!current?' opacity-60':'')}
            style={{background:current?'var(--stelaxis-accent-soft)':'var(--stelaxis-surface)',
              color:current?'var(--stelaxis-accent)':'var(--stelaxis-text)',borderColor:current?'var(--stelaxis-accent)':'var(--stelaxis-border)'}}>
            <button type="button" aria-pressed={current} aria-label={tier} disabled={lockedSession}
              className={'absolute inset-0 rounded-xl'+(lockedSession?' cursor-not-allowed':'')}
              onClick={()=>{if(lockedSession||current)return;if(s.reuseSession)ask(tier);else choose(tier);}}/>
            {isProtected(tier)?<ShieldCheck size={18} aria-hidden/>:<Cpu size={18} aria-hidden/>}
            <strong className="text-base" aria-hidden>{tier}</strong>
            <span className="text-xs" style={quiet}>{capacity?Number(capacity.toFixed(1))+' GB · ':''}
              {price==null?'CU/h 未登记':(source==='reference'?'参考 ':'会话估算 ')+price.toFixed(2)+' CU/h'}</span>
            {pack?.defaultHardware===tier&&<span className="text-xs">模型包默认</span>}
            {capacity>0&&estimate!==null&&<>
              <meter aria-label={tier+'显存预算'} className="w-full" min={0} max={capacity} value={Math.min(capacity,estimate)}/>
              <span className="text-[11px]" style={estimate>capacity?red:quiet}>预计 {estimate.toFixed(1)} GB{estimate>capacity?'（超出参考容量）':''}</span>
            </>}
          </div>;
        })}
      </div>
      <Area title="复用已有会话">
        <Select aria-label="复用已有会话" disabled={lockedSession} value={s.reuseSession??''} onChange={e=>{
          const session=h?.sessions.find(item=>item.id===e.target.value&&!item.blocked);
          const selected=provider?.tiers.find(t=>t===session?.hardware);
          if(e.target.value&&(!selected||!session))return;
          set({reuseSession:session?.id,hardware:selected??s.hardware,fallbackTiers:session?undefined:s.fallbackTiers,autoStopOnFinish:false});
        }}>
          <option value="">新建会话</option>
          {s.reuseSession&&!live&&<option disabled value={s.reuseSession}>所选会话不可用</option>}
          {h?.sessions.map(item=><option value={item.id} key={item.id} disabled={item.blocked}>
            {item.name} · {item.gpuName||item.hardware}{item.vram?' · '+(item.vram/1024).toFixed(1)+' GB':''}
            {item.lock?' · 占用中 '+item.lock:item.blocked?' · '+(item.blockedReason??'不可复用'):''}
          </option>)}
        </Select>
        {!lockedSession&&s.reuseSession&&(!live||live.blocked)&&<Button size="sm" onClick={()=>set({reuseSession:undefined,autoStopOnFinish:false})}>清除所选会话</Button>}
      </Area>
      <div className="flex justify-between items-center gap-2 flex-wrap">
        <span>最小显存</span>
        <fieldset disabled={lockedSession} className={lockedSession?'opacity-60':''}>
          <Tabs options={limits} value={String(s.minVramMib)} onChange={n=>{
            if(lockedSession)return;
            const minVramMib=Number(n);
            const nextFallbacks=fallbackChoices(provider,s.hardware,minVramMib).filter(t=>selectedFallbacks.includes(t));
            set({minVramMib,fallbackTiers:nextFallbacks.length?nextFallbacks:undefined});
          }}/>
        </fieldset>
      </div>
      {!s.minVramMib&&!s.reuseSession&&s.hardware!=='CPU'&&!!provider?.fallbackVramMib&&
        <p className="text-xs" style={quiet}>使用默认值时，排队任务会在申请前重新核对当时的显存下限。</p>}
      {bf16&&candidates.includes('T4')&&<p className="text-xs" style={quiet}>T4 不支持原生 BF16，已从降档备选中排除。</p>}
      {belowMinimum.length>0&&<p className="text-xs" style={quiet}>
        {belowMinimum.join('、')} 的{provider?.fallbackVramMib?'保守显存估算':'参考显存'}低于下限，已从降档备选中排除。
      </p>}
      {eligibleFallbacks.length>0&&!lockedSession&&<fieldset className="space-y-2 border-t pt-3" style={border}>
        <legend className="text-xs font-medium" style={quiet}>容量不足时的降档备选</legend>
        <p className="text-xs" style={quiet}>按勾选顺序逐档降低显存。要调整顺序，先取消较低档位。受保护显卡不参与降档。{selectedFallbacks.length>0&&' '+[s.hardware,...selectedFallbacks].join(' → ')}</p>
        <div className="flex flex-wrap gap-3">
          {eligibleFallbacks.map(tier=><label key={tier} className="flex items-center gap-1.5 text-xs cursor-pointer">
            <input type="checkbox" disabled={!canToggleFallback(tier,selectedFallbacks)} checked={selectedFallbacks.includes(tier)} onChange={e=>{
              const next=e.target.checked?[...selectedFallbacks,tier]:selectedFallbacks.filter(t=>t!==tier);
              set({fallbackTiers:next.length?next:undefined});
            }}/>
            {tier}
          </label>)}
        </div>
      </fieldset>}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <p role="status" className="text-xs" style={issue?red:quiet}>{issue||h?.message}</p>
        {(!h?.usable||h?.stale||h?.balance==null)&&<Button size="sm" variant="ghost" onClick={()=>host.navigate(provider?'/p/'+provider.id:'/plugins')}>前往云端算力</Button>}
      </div>
    </Group>
    <Group title="会话选项">
      <p className="text-xs" style={quiet}>缓存模式 · {effectiveDrive?'云盘缓存':effectiveCache?'本机缓存':'仅临时盘'}</p>
      {resuming&&effectiveDrive&&<p className="text-xs break-all" style={quiet}>云盘备份 · /content/drive/MyDrive/{s.driveSubdir}</p>}
      <div className="flex justify-between items-center gap-3">
        <div className="flex items-center gap-2 flex-wrap">完训自动停卡
          {block&&<Badge>{protect?'受保护':resuming?'恢复任务保留会话':'复用会话不自动停'}</Badge>}
        </div>
        <Switch ariaLabel="完训自动停卡" checked={!block&&s.autoStopOnFinish} disabled={block} onChange={v=>set({autoStopOnFinish:v})}/>
      </div>
      {form.mode==='engine'&&!resuming&&<div className="flex items-center justify-between gap-3 border-t pt-4" style={border}>
        <div>补齐运行依赖<p className="text-xs mt-1" style={quiet}>缺少常用依赖时在会话内创建独立环境，需要联网。PyTorch 和 GPU 专用扩展须预装。</p></div>
        <Switch ariaLabel="补齐运行依赖" checked={s.prepareEnv} onChange={v=>set({prepareEnv:v})}/>
      </div>}
      {catalog.storage&&!resuming&&<>
        <div className="border-t pt-4 flex items-center gap-2 justify-between" style={border}>
          启用缓存<Switch ariaLabel="启用缓存" checked={s.cache} onChange={v=>set({cache:v})}/></div>
        <div className="flex items-center gap-2 justify-between">
          <div>镜像源<p className="text-xs mt-1" style={quiet}>适用于支持镜像的公开下载。</p></div>
          <Switch ariaLabel="镜像源" checked={s.mirror} onChange={v=>set({mirror:v})}/></div>
        {catalog.drive&&provider?.mount&&<>
          <div className="flex items-center gap-2 justify-between">备份至云盘
            <Switch ariaLabel="备份至云盘" checked={s.useDrive} onChange={v=>set({useDrive:v})}/></div>
          {s.useDrive&&<Area title="备份子目录"><Input aria-label="备份子目录" value={s.driveSubdir} onChange={e=>set({driveSubdir:e.target.value})}/>
            <p className="text-xs break-all" style={drivePath.test(s.driveSubdir)?quiet:red}>{drivePath.test(s.driveSubdir)?
              '/content/drive/MyDrive/'+s.driveSubdir:!s.driveSubdir.trim()?'请填写备份子目录':'备份子目录包含不支持的字符'}</p></Area>}
        </>}
      </>}
    </Group>
    <Modal dangerous open={!!confirm} onClose={()=>ask(undefined)} title="切换显卡档位？">
      <p>切换档位将清除已选择的复用会话。</p>
      <div className="mt-4 flex justify-end gap-2"><Button data-stelaxis-cancel onClick={()=>ask(undefined)}>取消</Button>
        <Button onClick={()=>{if(confirm)choose(confirm);}}>切换档位</Button></div>
    </Modal>
  </div>;
}
