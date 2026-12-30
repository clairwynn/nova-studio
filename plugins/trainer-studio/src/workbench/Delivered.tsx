import React,{useState} from 'react';
import { Button, Modal, Select } from '@stelaxis/ui';
import type { RunRecord } from '@stelaxis/plugin-sdk';
import { FolderOpen } from 'lucide-react';
import { failure, numeric, obj, plug, post, readOnly, rows, studio, value, type Host } from './state.js';
import { border, Group, quiet, red } from './Controls.js';

const targetLabels:Record<string,string>={local:'本机',remote_drive:'会话云盘',storage_local:'本机缓存',comfy_lora:'ComfyUI',cloud_drive:'云盘'};
function Size({bytes}:{bytes:unknown}){
  const n=numeric(bytes);
  if(n===null)return <>未知</>;
  if(n>=1024**3)return <>{(n/1024**3).toFixed(2)} GiB</>;
  if(n>=1024**2)return <>{(n/1024**2).toFixed(1)} MiB</>;
  return <>{n.toLocaleString()} B</>;
}
export function Delivered({host,run,replay,comfy}:{host:Host;run:RunRecord;replay:()=>void;comfy?:string}){
  const state=obj(obj(run.metrics).deliveryState);
  const [error,report]=useState('');
  const [busy,wait]=useState(false);
  const [instances,show]=useState<RunRecord[]>([]);
  const [target,pick]=useState('');
  const [index,weightIndex]=useState<number>();
  const verified=state.deliveryVerified===true;
  const list=rows(state.verifiedWeights);
  const primary=obj(state.primaryWeight);
  if(!list.length&&primary.file)list.push(primary);
  const choices=(Array.isArray(state.loraFiles)?state.loraFiles:[]).flatMap((file:unknown,index:number)=>{
    const path=value(file).replace(/\\/gu,'/');
    if(!path.toLowerCase().endsWith('.safetensors'))return [];
    const recorded=list.find(weight=>{
      const name=value(weight.file).replace(/\\/gu,'/');
      return !!name&&(path===name||path.endsWith('/'+name));
    });
    return [{index,name:value(recorded?.file)||path.split('/').at(-1)||path}];
  });
  const selectedIndex=choices.some(choice=>choice.index===index)?index:choices[0]?.index;
  const failed=rows(state.failedTargets);
  const failedSet=new Set(failed.map(item=>value(item.target)));
  const completedTargets=Array.isArray(state.completedTargets)?state.completedTargets.map(item=>value(item)):[];
  const missingTargets=(Array.isArray(state.requiredTargets)?state.requiredTargets.map(item=>value(item)):[])
    .filter(t=>t&&!completedTargets.includes(t)&&!failedSet.has(t));
  const missingFiles=[
    ...(Array.isArray(state.missingFiles)?state.missingFiles.map(file=>value(file)||value(obj(file).file)).filter(Boolean):[]),
    ...(!verified&&!list.length&&value(obj(obj(state.requirements).gracefulWeightPolicy).expectedCheckpoint)
      ?[value(obj(obj(state.requirements).gracefulWeightPolicy).expectedCheckpoint)]:[]),
  ];
  const base=studio+'/runs/'+encodeURIComponent(run.id);
  const comfyPluginId=typeof comfy==='string'&&comfy.trim()?comfy.trim():'';
  const enabled=Boolean(comfyPluginId);
  async function task(fn:()=>Promise<void>){
    if(busy)return;
    wait(true);report('');
    try{await fn();}catch(e){report(failure(e));}finally{wait(false);}
  }
  const openFolder=async()=>{
    const r=await host.fetchJson<{opened:boolean;path:string}>(base+'/open-folder',post());
    host.toast('success',r.opened?'已打开目录':'已定位目录',r.path);
  };
  const send=async()=>{
    if(!comfyPluginId||selectedIndex===undefined)throw new Error('没有可发送的已核验权重');
    const query='/api/core/runs?kind=comfyui&pluginId='+encodeURIComponent(comfyPluginId)+'&limit=200';
    const candidates=(await host.fetchJson<{runs:RunRecord[]}>(query)).runs
      .filter(r=>!r.legacyReadOnly&&r.status==='running'&&r.session&&r.pluginId===comfyPluginId);
    if(!candidates.length){host.navigate('/p/'+encodeURIComponent(comfyPluginId)+'?deliveryRunId='+encodeURIComponent(run.id)+'&deliveryIndex='+selectedIndex);return;}
    pick(candidates.length===1?candidates[0]!.id:'');show(candidates);
  };
  const dispatch=async()=>{
    if(!enabled||selectedIndex===undefined||!instances.some(r=>r.id===target))throw new Error('请核对接收实例');
    const r=await host.fetchJson<{ok:boolean;syncedCount?:number;loraFiles?:number;error?:string}>(
      plug(comfyPluginId)+'/sync-lora',post({runId:target,deliverySelection:{runId:run.id,index:selectedIndex}}));
    if(!r.ok)throw new Error(r.error||'权重未同步');
    host.toast('success','权重已发送',String(r.syncedCount??r.loraFiles??1)+' 个文件');show([]);
  };
  const legacy=readOnly(run);
  const canSend=verified&&state.archivedAllRequiredTargets===true&&run.status==='completed'&&!legacy&&enabled&&choices.length>0;
  const location=run.metrics.localOutputPath||value(run.config.localOutputDir);
  return <Group title={legacy?'已落盘位置':verified?'已核验的权重':'交付状态'} sub={location?<span data-stelaxis-copy={location} role="button" tabIndex={0} aria-label="复制本机目录" title={location} className="block truncate">{location}</span>:'未记录本地位置'}>
    {!!run.metrics.driveOutputPath&&<p data-stelaxis-copy={run.metrics.driveOutputPath} role="button" tabIndex={0} aria-label="复制云盘目录" style={quiet} className="text-xs break-all">{run.metrics.driveOutputPath}</p>}
    {verified&&list.map((weight,i)=><div key={i} className="flex items-center gap-4 text-xs flex-wrap border-b pb-3" style={border}>
      <span className="flex-1 min-w-40 break-all">{value(weight.file)}</span>
      <span><Size bytes={weight.bytes}/></span>
      <code data-stelaxis-copy={value(weight.sha256)} role="button" tabIndex={0} aria-label="复制文件摘要" title={value(weight.sha256)}>{value(weight.sha256).slice(0,8)}</code>
    </div>)}
    {!!failed.length&&<ul className="space-y-1 text-xs" style={red}>{failed.map((item,i)=><li key={i}>
      {targetLabels[value(item.target)]??'交付位置'} · {value(item.error,'核验未完成')}
    </li>)}</ul>}
    {!verified&&(missingFiles.length>0||missingTargets.length>0)&&<ul className="space-y-1 text-xs" style={red}>
      {missingFiles.map((file,i)=><li key={'f-'+i}>缺失或未核验文件 · {file}</li>)}
      {missingTargets.map(t=><li key={'t-'+t}>未完成归档目标 · {targetLabels[t]??t}</li>)}
    </ul>}
    <div className="flex gap-2 flex-wrap">
      {location&&<Button disabled={busy} onClick={()=>void task(openFolder)}><FolderOpen size={15}/>打开目录</Button>}
      {canSend&&choices.length>1&&<Select aria-label="选择要发送的权重" value={selectedIndex} onChange={e=>weightIndex(Number(e.target.value))}>
        {choices.map(w=><option key={w.index} value={w.index}>{w.name}</option>)}
      </Select>}
      {canSend&&<Button aria-label="发送到 ComfyUI" disabled={busy} onClick={()=>void task(send)}>推至 ComfyUI</Button>}
      {!legacy&&state.retryable===true&&<Button disabled={busy} onClick={()=>void task(async()=>{
        await host.fetchJson(base+'/retry-delivery',post());host.toast('success','交付已重试');
      })}>重试交付</Button>}
      {!legacy&&<Button onClick={replay} disabled={busy}>再跑一次</Button>}
    </div>
    {error&&<p role="alert" style={red}>{error}</p>}
    <Modal open={!!instances.length} title="发送到 ComfyUI" onClose={()=>show([])} closeDisabled={busy}>
      <div className="space-y-4">
        <Select aria-label="接收实例" value={target} onChange={e=>pick(e.target.value)}>
          <option value="">选择接收实例</option>
          {instances.map(r=><option key={r.id} value={r.id}>{r.title} · {r.session?.name}</option>)}
        </Select>
        {error&&<p style={red}>{error}</p>}
        <div className="flex gap-2 justify-end"><Button disabled={busy} onClick={()=>show([])}>取消</Button>
          <Button variant="primary" disabled={busy||!target} onClick={()=>void task(dispatch)}>确认发送</Button></div>
      </div>
    </Modal>
  </Group>;
}
