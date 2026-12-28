import React,{useState} from 'react';
import { Button, Modal, Select } from '@stelaxis/ui';
import type { RunRecord } from '@stelaxis/plugin-sdk';
import { FolderOpen } from 'lucide-react';
import { comfyId, failure, numeric, obj, plug, post, readOnly, rows, studio, value, type Host } from './state.js';
import { border, Group, quiet, red } from './Controls.js';

function Size({bytes}:{bytes:unknown}){
  const n=numeric(bytes);
  if(n===null)return <>未知</>;
  if(n>=1024**3)return <>{(n/1024**3).toFixed(2)} GiB</>;
  if(n>=1024**2)return <>{(n/1024**2).toFixed(1)} MiB</>;
  return <>{n.toLocaleString()} B</>;
}
export function Delivered({host,run,replay}:{host:Host;run:RunRecord;replay:()=>void}){
  const state=obj(obj(run.metrics).deliveryState);
  const [error,report]=useState('');
  const [busy,wait]=useState(false);
  const [instances,show]=useState<RunRecord[]>([]);
  const [target,pick]=useState('');
  const verified=state.deliveryVerified===true;
  const list=rows(state.verifiedWeights);
  const primary=obj(state.primaryWeight);
  if(!list.length&&primary.file)list.push(primary);
  const base=studio+'/runs/'+encodeURIComponent(run.id);
  const enabled=host.isPluginActive?.(comfyId);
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
    const query='/api/core/runs?kind=comfyui&pluginId='+comfyId+'&limit=200';
    const candidates=(await host.fetchJson<{runs:RunRecord[]}>(query)).runs
      .filter(r=>!r.legacyReadOnly&&r.status==='running'&&r.session&&r.pluginId===comfyId);
    if(!candidates.length){host.navigate('/p/'+comfyId+'?deliveryRunId='+encodeURIComponent(run.id));return;}
    pick(candidates.length===1?candidates[0]!.id:'');show(candidates);
  };
  const dispatch=async()=>{
    if(!enabled||!instances.some(r=>r.id===target))throw new Error('请核对接收实例');
    const r=await host.fetchJson<{ok:boolean;syncedCount?:number;loraFiles?:number;error?:string}>(
      plug(comfyId)+'/sync-lora',post({runId:target,deliverySelection:{runId:run.id}}));
    if(!r.ok)throw new Error(r.error||'权重未同步');
    host.toast('success','权重已发送',String(r.syncedCount??r.loraFiles??1)+' 个文件');show([]);
  };
  const legacy=readOnly(run);
  const canSend=verified&&!legacy&&!!enabled&&!!list.length;
  const location=run.metrics.localOutputPath||value(run.config.localOutputDir);
  return <Group title={legacy?'已落盘位置':verified?'已核验的权重':'交付状态'} sub={location?<span data-stelaxis-copy={location} role="button" tabIndex={0} aria-label="复制本机目录" title={location} className="block truncate">{location}</span>:'未记录本地位置'}>
    {!!run.metrics.driveOutputPath&&<p data-stelaxis-copy={run.metrics.driveOutputPath} role="button" tabIndex={0} aria-label="复制云盘目录" style={quiet} className="text-xs break-all">{run.metrics.driveOutputPath}</p>}
    {verified&&list.map((weight,i)=><div key={i} className="flex items-center gap-4 text-xs flex-wrap border-b pb-3" style={border}>
      <span className="flex-1 min-w-40 break-all">{value(weight.file)}</span>
      <span><Size bytes={weight.bytes}/></span>
      <code data-stelaxis-copy={value(weight.sha256)} role="button" tabIndex={0} aria-label="复制文件摘要" title={value(weight.sha256)}>{value(weight.sha256).slice(0,8)}</code>
    </div>)}
    {!legacy&&<div className="flex gap-2 flex-wrap">
      {verified&&location&&<Button disabled={busy} onClick={()=>void task(openFolder)}><FolderOpen size={15}/>打开目录</Button>}
      {canSend&&<Button aria-label="发送到 ComfyUI" disabled={busy} onClick={()=>void task(send)}>推至 ComfyUI</Button>}
      {state.retryable===true&&<Button disabled={busy} onClick={()=>void task(async()=>{
        await host.fetchJson(base+'/retry-delivery',post());host.toast('success','交付已重试');
      })}>重试交付</Button>}
      <Button onClick={replay} disabled={busy}>再跑一次</Button>
    </div>}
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
