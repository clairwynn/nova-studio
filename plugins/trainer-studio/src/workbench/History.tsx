import React,{useEffect,useState} from 'react';
import type {RunRecord} from '@stelaxis/plugin-sdk';
import { Badge, Button, Input, InspectorDrawer, Modal, Select } from '@stelaxis/ui';
import { border, quiet, red } from './Controls.js';
import { duration } from './Overview.js';
import { failure, obj, post, readOnly, studio, value, type Host } from './state.js';
import { activeRun, statuses, type Records } from './useRecords.js';

interface Props {
  records:Records;host:Host;engineReady:boolean;
  close:()=>void;
  view:(id:string,logs?:boolean)=>void;
  choose:(run:RunRecord,mode:'replay'|'initWeightsPath'|'resumeStatePath')=>void;
}
const pack=(r:RunRecord)=>value(obj(obj(r.config.extraConfig).stelaxisV3).modelPackId)||value(r.config.profileId);
const mode=(r:RunRecord)=>value(obj(obj(r.config.extraConfig).stelaxisV3).mode)||value(r.config.mode);
const gpu=(r:RunRecord)=>r.session?.gpuName||r.session?.hardware||value(r.config.hardware);
const datasetLabel=(r:RunRecord)=>value(r.config.datasetName)||value(r.config.datasetId);
export function History({records,host,engineReady,close,choose,view}:Props){
  const [origin,select]=useState<RunRecord>();
  const [removed,confirm]=useState<RunRecord>();
  const [hidden,hide]=useState<string[]>([]);
  const [error,report]=useState('');
  const [busy,wait]=useState(false);
  const [query,search]=useState('');
  const [status,filterStatus]=useState('');
  const [kind,filterKind]=useState('');
  const [family,filterFamily]=useState('');
  const [version,filterVersion]=useState('');
  const [order,sort]=useState('newest');
  const limit=records.historyLimit;
  useEffect(()=>{
    const task=new AbortController();
    void host.fetchJson<{ids:string[]}>(studio+'/v3/history/hidden',{...post(),signal:task.signal})
      .then(data=>{if(!task.signal.aborted)hide(data.ids);}).catch(()=>undefined);
    return ()=>task.abort();
  },[host]);
  const remove=async()=>{
    if(busy||!removed)return;
    wait(true);report('');
    try{
      const response=await host.fetchJson<{hidden:boolean}>(studio+'/v3/runs/'+encodeURIComponent(removed.id)+'/hide',
        post({confirmRunId:removed.id}));
      if(!response.hidden)throw new Error('记录未移除');
      hide(list=>[...list,removed.id]);confirm(undefined);
    }catch(e){report(failure(e));}finally{wait(false);}
  };
  const packs=[...new Set(records.history.map(pack).filter(Boolean))].sort();
  const needle=query.trim().toLocaleLowerCase();
  const matches=records.history.filter(r=>!hidden.includes(r.id)&&(!status||r.status===status)&&(!kind||mode(r)===kind)&&
    (!family||pack(r)===family)&&(!version||readOnly(r)===(version==='legacy'))&&
    (!needle||[r.title,r.id,pack(r),gpu(r),datasetLabel(r),value(r.config.datasetId)].some(s=>s.toLocaleLowerCase().includes(needle))));
  const shown=matches.sort((a,b)=>order==='oldest'?a.startedAt-b.startedAt:order==='duration'?
    ((b.finishedAt??b.updatedAt)-b.startedAt)-((a.finishedAt??a.updatedAt)-a.startedAt):b.startedAt-a.startedAt);
  const handoff=origin?.metrics.verifiedHandoff;
  const capped=records.history.filter(r=>!r.legacyReadOnly).length>=200||records.history.filter(r=>r.legacyReadOnly).length>=200;
  return <InspectorDrawer open title="历史" onClose={close} wide>
    {records.error&&<div role="alert" className="flex justify-between gap-2">
      {records.error}<Button size="sm" onClick={records.reload}>重试</Button>
    </div>}
    <Input aria-label="搜索训练记录" placeholder="任务名、模型包、显卡、相册或编号" value={query} onChange={e=>search(e.target.value)}/>
    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
      <Select aria-label="筛选状态" value={status} onChange={e=>filterStatus(e.target.value)}>
        <option value="">全部状态</option>{Object.entries(statuses).map(([k,text])=><option key={k} value={k}>{text}</option>)}</Select>
      <Select aria-label="筛选训练方式" value={kind} onChange={e=>filterKind(e.target.value)}>
        <option value="">全部方式</option><option value="engine">训练引擎</option><option value="script">自定义脚本</option>
      </Select>
      <Select aria-label="筛选模型包" value={family} onChange={e=>filterFamily(e.target.value)}>
        <option value="">全部模型包</option>{packs.map(p=><option key={p}>{p}</option>)}
      </Select>
      <Select aria-label="筛选记录版本" value={version} onChange={e=>filterVersion(e.target.value)}>
        <option value="">全部版本</option><option value="current">当前版</option><option value="legacy">旧版</option>
      </Select>
      <Select aria-label="训练记录排序" value={order} onChange={e=>sort(e.target.value)}>
        <option value="newest">最新开始优先</option><option value="oldest">最早开始优先</option><option value="duration">训练时长降序</option>
      </Select>
    </div>
    {!engineReady&&<p className="text-xs" style={quiet}>训练引擎未启用，复用和续训暂不可用。</p>}
    {!shown.length&&<p style={quiet}>{records.loaded?'没有符合条件的记录':'正在读取历史…'}</p>}
    {shown.slice(0,limit).map(r=>{
      const legacy=readOnly(r), available=!!r.metrics.verifiedHandoff?.weights, paused=r.status==='paused';
      const spent=r.metrics.spentCu??r.metrics.estimatedRunCu;
      return <article key={r.id} className="space-y-2 border-b pb-4 text-sm" style={border}>
        <div className="flex gap-2 flex-wrap items-center">
          <h3 className="font-semibold break-words min-w-0">{r.title}</h3>
          <Badge tone={r.status==='failed'?'danger':r.status==='completed'?'success':'neutral'}>{statuses[r.status]??r.status}</Badge>
          {legacy&&<Badge>旧版只读</Badge>}
          {r.metrics.archivedAllRequiredTargets&&<Badge>备份已核验</Badge>}
          <span className="ml-auto text-xs" style={quiet}>{new Date(r.startedAt).toLocaleString('zh-CN',{hour12:false})}</span>
        </div>
        <div style={quiet} className="flex gap-x-4 gap-y-1 flex-wrap text-xs tabular-nums">
          <span>{r.metrics.step??'—'} / {r.metrics.totalSteps??'—'} 步</span>
          <span>{duration((r.finishedAt??r.updatedAt)-r.startedAt)}</span>
          {gpu(r)&&<span>{gpu(r)}</span>}{pack(r)&&<span>{pack(r)}</span>}
          {datasetLabel(r)&&<span>{datasetLabel(r)}</span>}
          {r.metrics.loss!==undefined&&<span>Loss {Number(r.metrics.loss.toPrecision(5))}</span>}
          {spent!==undefined&&<span>{r.metrics.spentCu===undefined?'估算 ':''}{spent.toFixed(2)} CU</span>}
        </div>
        <code data-stelaxis-copy={r.id} role="button" tabIndex={0} aria-label="复制任务编号" className="break-all text-xs" style={quiet}>{r.id}</code>
        <div className="flex gap-2 flex-wrap">
          <Button size="sm" onClick={()=>view(r.id)}>查看详情</Button>
          <Button size="sm" onClick={()=>choose(r,'replay')} disabled={legacy||!engineReady}>复用配置</Button>
          <Button size="sm" onClick={()=>paused?view(r.id):select(r)} disabled={legacy||!available||!engineReady}>从断点续训</Button>
          <Button size="sm" variant="ghost" onClick={()=>view(r.id,true)}>查看日志</Button>
          {!legacy&&!activeRun(r)&&<Button size="sm" variant="ghost" onClick={()=>{report('');confirm(r);}}>从列表移除</Button>}
        </div>
        {legacy&&r.metrics.localOutputPath&&<p className="text-xs break-all" style={quiet}>{r.metrics.localOutputPath}</p>}
      </article>;
    })}
    {shown.length>limit&&<Button onClick={()=>records.moreHistory()}>显示更多</Button>}
    {capped&&<p className="text-xs" style={quiet}>当前接口每类最多读取最近 200 条，筛选范围为已加载记录。</p>}
    <Modal open={!!origin} title="选择训练起点" onClose={()=>select(undefined)}>
      <div className="space-y-4 text-sm">
        <p>第 {handoff?.step} 步 · {origin?.title}</p>
        <p className="break-all text-xs" style={quiet}>{handoff?.weights.path}</p>
        {handoff&&<p className="break-all text-xs" style={quiet}>{(handoff.weights.size/1024**2).toFixed(2)} MiB · SHA-256 {handoff.weights.sha256}</p>}
        <Button onClick={()=>origin&&choose(origin,'initWeightsPath')}>只加载权重，步数归零</Button>
        {handoff?.state&&<div className="space-y-2">
          <p className="text-xs break-all" style={quiet}>恢复步数、优化器、调度器和随机状态。清单 SHA-256 {handoff.state.manifestSha256}</p>
          <Button variant="primary" onClick={()=>origin&&choose(origin,'resumeStatePath')}>恢复完整状态</Button>
        </div>}
      </div>
    </Modal>
    <Modal open={!!removed} dangerous closeDisabled={busy} title="从训练历史移除？" onClose={()=>confirm(undefined)}>
      <p>「{removed?.title}」将从工作台历史列表移除，日志和产物仍保留。</p>
      {error&&<p role="alert" className="mt-2" style={red}>{error}</p>}
      <div className="mt-4 flex justify-end gap-2"><Button data-stelaxis-cancel disabled={busy} onClick={()=>confirm(undefined)}>取消</Button>
        <Button variant="danger" disabled={busy} onClick={()=>void remove()}>确认移除</Button></div>
    </Modal>
  </InspectorDrawer>;
}
