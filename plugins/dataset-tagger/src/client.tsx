import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Card, ErrorState, Input, ProgressBar, Select, Skeleton, useDraftGuard } from '@stelaxis/ui';
import type { PluginClientHost, TaggerBackend } from '@stelaxis/plugin-sdk';
import type { TagProgress } from './job.js';
import { ProfileEditor, type SafeProfile } from './ProfileEditor.js';

function slot(value:unknown):value is {datasetId:string;files:string[]}{
  return typeof value==='object'&&value!==null&&'datasetId'in value&&typeof value.datasetId==='string'&&
    value.datasetId.length>0&&'files'in value&&Array.isArray(value.files)&&value.files.every(f=>typeof f==='string');
}
const stages={running:'正在打标',completed:'已处理',cancelled:'已取消',failed:'未完成'};
function Page({host,pluginId,subPath}:{host:PluginClientHost;pluginId:string;subPath?:string}){
  let context:unknown;
  try{context=JSON.parse(subPath??'null');}catch{context=null;}
  if(!slot(context))return <a href="/p/stelaxis.dataset-studio" onClick={e=>{e.preventDefault();host.navigate('/p/stelaxis.dataset-studio');}}>返回数据集</a>;
  return <Tagging host={host} api={'/api/plugins/'+pluginId} {...context}/>;
}
function Tagging({host,api,datasetId,files}:{host:PluginClientHost;api:string;datasetId:string;files:string[]}){
  const [options,setOptions]=useState<TaggerBackend[]>([]),[backend,setBackend]=useState('wd14');
  const [profile,setProfile]=useState<SafeProfile>(),[confirmed,setConfirmed]=useState(false);
  const [hybridStrategy,setHybridStrategy]=useState('parallel');
  const [mode,setMode]=useState('tags'),[scope,setScope]=useState(files.length?'selected':'missing');
  const [overwrite,setOverwrite]=useState('skip'),[prefix,setPrefix]=useState('');
  const [job,setJob]=useState<TagProgress|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [reload,setReload]=useState(0),[dirty,setDirty]=useState(false);
  const [saving,setSaving]=useState(false);
  const [usedPrefix,setUsedPrefix]=useState('');
  const requestedBackend=useRef<string|undefined>(undefined);
  const guard=useDraftGuard(true,[dirty],()=>{
    const next=requestedBackend.current;
    setDirty(false);setConfirmed(false);setError('');
    if(next&&next!==backend)setBackend(next);
    else setReload(n=>n+1);
  },busy||saving);
  const switchBackend=(next?:string)=>{
    requestedBackend.current=next;
    guard.requestClose();
  };
  const version=useRef(0);
  const report=(e:unknown)=>setError(e instanceof Error?e.message:'无法读取后端配置');
  const refresh=useCallback(async()=>{
    const gen=++version.current;
    const result=await host.fetchJson<{job:TagProgress|null}>(api+'/jobs?datasetId='+encodeURIComponent(datasetId));
    if(version.current===gen)setJob(result.job);
  },[api,host,datasetId]);
  const load=useCallback(async()=>{
    const result=await host.fetchJson<{backends:TaggerBackend[]}>(api+'/backends');
    setOptions(result.backends);
  },[api,host]);
  useEffect(()=>{
    void load().catch(report);void refresh().catch(report);
    const off=host.subscribe(e=>{
      if(e.type!=='dataset.tagger.progress'||e.datasetId!==datasetId)return;
      if(e.stage!=='running'){void refresh().catch(report);return;}
      setJob(prev=>({jobId:e.jobId??'',stage:'running',datasetId,done:e.done,total:e.total,
        executionProvider:'executionProvider'in e&&typeof e.executionProvider==='string'?e.executionProvider:
          prev?.jobId===e.jobId?prev?.executionProvider:undefined,
        failures:prev?.jobId===e.jobId?prev?.failures??[]:[]}));
    });
    return ()=>{version.current++;off();};
  },[host,api,datasetId,refresh,load,reload]);
  useEffect(()=>{
    let alive=true;
    setProfile(undefined);setConfirmed(false);setDirty(false);
    if(backend==='wd14')setMode('tags');
    void host.fetchJson<SafeProfile>(api+'/settings?backendId='+encodeURIComponent(backend))
      .then(p=>{if(alive)setProfile(p);}).catch(e=>{if(alive)report(e);});
    return ()=>{alive=false;};
  },[host,api,backend,reload]);
  const running=job?.stage==='running',remote=backend==='api';
  const ready=!!options.find(o=>o.id===backend)?.ready&&profile?.backendId===backend&&(!remote||confirmed)&&!dirty;
  const failed=job?.failures.map(f=>f.file).filter(Boolean)??[];
  const act=async(action:'start'|'cancel'|'retry')=>{
    if(busy||saving)return;
    setBusy(true);setError('');
    try{
      const retry=action==='retry';
      const body=action==='cancel'?{}:{datasetId,mode,hybridStrategy:mode==='hybrid'?hybridStrategy:undefined,backendId:backend,scope:retry?'selected':scope,
        selectedFiles:retry?failed:scope==='selected'?files:undefined,overwriteMode:overwrite,triggerPrefix:prefix,
        confirmedEndpoint:remote&&confirmed?profile?.baseUrl:undefined};
      await host.fetchJson(api+'/jobs'+(action==='cancel'?'/'+job?.jobId+'/cancel':''),
        {method:'POST',body:JSON.stringify(body)});
      if(action!=='cancel')setUsedPrefix(prefix);
      setConfirmed(false);await refresh();
    }catch(e){report(e);}finally{setBusy(false);}
  };
  return <div className="space-y-4 text-sm" data-stelaxis-busy={busy||saving} data-stelaxis-unsaved={prefix!==usedPrefix}>
    {guard.prompt}
    {error&&<ErrorState description={error} onRetry={()=>switchBackend()}/>}
    {!options.length?<Skeleton/>:<div className="grid gap-4" style={{gridTemplateColumns:'repeat(auto-fit,minmax(min(285px,100%),1fr))'}}>
      <Card className="p-4">
        <ProfileEditor host={host} api={api} backends={options} backend={backend} select={switchBackend}
          busy={saving} setBusy={setSaving}
          profile={profile} disabled={busy||running} changed={()=>{setDirty(true);setConfirmed(false);}}
          onChange={p=>{setProfile(p);setConfirmed(false);setDirty(false);void load().catch(report);}}/>
        {dirty&&<div className="mt-2 flex items-center gap-2">
          <p role="status" className="text-xs">保存配置后再打标。</p>
          <Button size="sm" disabled={busy||saving} onClick={()=>switchBackend()}>放弃配置修改</Button>
        </div>}
      </Card>
      <Card className="p-4">
        <fieldset className="space-y-3" disabled={busy||running||saving}>
          <label className="block">模式<Select value={mode} onChange={e=>setMode(e.target.value)}>
            <option value="tags">标签</option>
            {backend!=='wd14'&&<><option value="natural">自然语言</option><option value="hybrid">标签与描述</option>
              <option value="video_frames">视频抽帧</option></>}
          </Select></label>
          {mode==='hybrid'&&<label className="block">请求方式<Select value={hybridStrategy}
            onChange={e=>setHybridStrategy(e.target.value)}><option value="parallel">并行请求</option>
            <option value="combined">单次请求</option></Select></label>}
          <label className="block">范围<Select value={scope} onChange={e=>setScope(e.target.value)}>
            <option value="missing">缺标注</option><option value="selected" disabled={!files.length}>当前选中（{files.length}）</option>
            <option value="all">全部</option></Select></label>
          <label className="block">已有标注<Select value={overwrite} onChange={e=>setOverwrite(e.target.value)}>
            <option value="skip">跳过已有</option><option value="append">追加</option><option value="overwrite">覆盖</option></Select></label>
          <label className="block">触发词前缀<Input value={prefix} maxLength={250} onChange={e=>setPrefix(e.target.value)}/></label>
          {prefix!==usedPrefix&&<Button size="sm" onClick={()=>setPrefix(usedPrefix)}>还原前缀</Button>}
          {remote&&profile?.baseUrl&&<label className="block break-all text-xs">
            <input type="checkbox" checked={confirmed} disabled={dirty} onChange={e=>setConfirmed(e.target.checked)}/>
            同意向 {profile.baseUrl} 发送本次选定的图像或视频帧。对方可能收费。</label>}
          {overwrite==='overwrite'&&scope!=='missing'&&<p className="text-xs">将替换原标注。请确认所选范围。</p>}
        </fieldset>
      </Card>
    </div>}
    <Card className="p-4 space-y-3">
      {job&&<div className="space-y-2 text-xs" aria-live="polite">
        <p>{stages[job.stage]} · {job.done} / {job.total} · 失败 {job.failures.length} 项</p>
        {job.executionProvider&&<p>推理后端 · {job.executionProvider}</p>}
        <ProgressBar value={job.done} max={Math.max(1,job.total)}/>
        {!running&&!job.total&&!job.failures.length&&<p>没有符合模式、范围和覆盖策略的素材。</p>}
        <div className="max-h-40 overflow-auto">{job.failures.map((f,i)=><p key={i}>{f.file} · {f.reason}</p>)}</div>
      </div>}
      <p className="text-xs">同时运行一个打标任务。</p>
      <div className="flex gap-2">
        {running?<Button onClick={()=>void act('cancel')} disabled={busy||saving}>取消打标</Button>:
          <Button variant="primary" disabled={!ready||busy||saving||scope==='selected'&&!files.length} onClick={()=>void act('start')}>开始打标</Button>}
        {!running&&!!failed.length&&<Button disabled={!ready||busy||saving} onClick={()=>void act('retry')}>重试失败项</Button>}
      </div>
    </Card>
  </div>;
}
export default {Page};
