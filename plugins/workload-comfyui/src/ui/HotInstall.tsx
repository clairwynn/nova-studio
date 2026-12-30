import React,{useEffect,useState} from 'react';
import {Button,Input,Modal,Select,Switch} from '@stelaxis/ui';
import type {ComfyInstallResult,StorageFavorite} from '@stelaxis/plugin-sdk';
import {errorText,type FleetApi} from './useInstances.js';

import type {HotInstallSelection as Request} from '../hotInstall.js';
import type {LocalModel} from '../workflowInspection.js';
type Source=Pick<StorageFavorite,'id'|'identity'|'name'|'category'>;
const labels={lora:'LoRA',model:'底模',vae:'VAE',text_encoder:'文本编码器',controlnet:'ControlNet',node:'自定义节点'};
export function HotInstall({api,id,updated}:{api:FleetApi;id:string;updated:()=>void}){
  const [kind,choose]=useState<Request['kind']>('lora'),[file,setFile]=useState(''),[repo,type]=useState('');
  const [sources,setSources]=useState<Source[]>([]),[sourceId,select]=useState('');
  const [localModels,setLocalModels]=useState<LocalModel[]>([]),[localId,setLocalId]=useState('');
  const [pending,setPending]=useState<Request>();
  const [mirror,setMirror]=useState<boolean>(),[cache,setCache]=useState<boolean>();
  const [working,setWorking]=useState(false),[error,setError]=useState('');
  useEffect(()=>{
    const control=new AbortController();
    void api.get<{sources:Source[]}>('/model-sources',control.signal).then(d=>setSources(d.sources))
      .catch(e=>{if(!control.signal.aborted)setError(errorText(e));});
    void api.get<{models:LocalModel[]}>('/local-models',control.signal)
      .then(value=>{if(!control.signal.aborted)setLocalModels(value.models);})
      .catch(()=>{if(!control.signal.aborted)setLocalModels([]);});
    return ()=>control.abort();
  },[api]);
  const chosen=sources.find(s=>s.id===sourceId);
  const request:Request={kind,onConflict:'skip',...(chosen?{preferMirror:mirror,useRemoteCache:cache}:{}),...(kind==='node'?{repoUrl:repo.trim()}:
    chosen?{sourceId:chosen.id,sourceIdentity:chosen.identity}:localId?{localModelId:localId}:{localPath:file})};
  async function pick(){
    try{
      const value=await api.host.pickFile({title:'选择模型权重',extensions:['safetensors','ckpt','pt','pth','bin','gguf']});
      if(value){setFile(value);select('');setLocalId('');}
    }catch(e){setError(errorText(e));}
  }
  async function install(r:Request){
    if(working)return;
    setWorking(true);setError('');
    try{
      const data=await api.post<ComfyInstallResult>('/instances/'+id+'/hot-install',r);
      if(data.conflict&&r.onConflict==='skip'){setPending(r);return;}
      if(!data.ok)throw new Error(data.error||'未能导入文件');
      api.host.toast('success',data.refresh?'已加入当前服务':'已写入云端，服务尚未确认加载',
        data.refresh?data.installedPath:'保留当前队列和进程，稍后在 ComfyUI 中刷新查看。');
      setPending(undefined);setFile('');select('');setLocalId('');type('');updated();
    }catch(e){setPending(undefined);setError(errorText(e));}
    finally{setWorking(false);}
  }
  return <div className="space-y-3 text-xs">
    <div className="flex items-center flex-wrap gap-2">
      <Select aria-label="资源类型" className="max-w-40" disabled={working} value={kind}
        onChange={e=>{choose(e.target.value as Request['kind']);setFile('');select('');setLocalId('');setError('');}}>
        {Object.entries(labels).map(([value,label])=><option key={value} value={value}>{label}</option>)}
      </Select>
      {kind==='node'?<Input aria-label="节点仓库" value={repo} disabled={working} className="min-w-56 flex-1"
        onChange={e=>type(e.target.value)} placeholder="受信任的 HTTPS 节点仓库"/>:<>
        {sources.length>0&&<Select aria-label="模型源" className="min-w-48 flex-1" value={sourceId} disabled={working}
          onChange={e=>{select(e.target.value);setFile('');setLocalId('');}}>
          <option value="">从模型源选择…</option>
          {sources.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
        </Select>}
        {localModels.length>0&&<Select aria-label="本机模型目录" className="min-w-48 flex-1" value={localId} disabled={working}
          onChange={event=>{setLocalId(event.target.value);select('');setFile('');}}>
          <option value="">从本机模型目录选择…</option>
          {localModels.map(model=><option key={model.id} value={model.id}>{model.folder}/{model.file}</option>)}
        </Select>}
        <Button variant="secondary" onClick={()=>void pick()} disabled={working}>选择本机文件</Button>
      </>}
      <Button variant="primary" disabled={working||(kind==='node'?!repo.trim():!chosen&&!file&&!localId)}
        onClick={()=>void install(request)}>{working?'正在导入…':'装入当前实例'}</Button>
    </div>
    {!!chosen&&kind!=='node'&&<div className="flex flex-wrap gap-4">
      <Switch label="允许公开源使用镜像" checked={mirror!==false} onChange={setMirror}/>
      <Switch label="使用模型缓存" checked={cache!==false} onChange={setCache}/>
    </div>}
    {kind==='node'?<p>节点可能包含可执行代码。仅安装你信任的仓库，安装不会重启服务。</p>:
      file?<p className="break-all">{file}</p>:<p>导入时保留同名文件，出图队列不中断。</p>}
    {error&&<p role="alert" style={{color:'var(--stelaxis-amber)'}}>{error}</p>}
    {pending&&<Modal open dangerous title="云端已有同名文件" closeDisabled={working} onClose={()=>setPending(undefined)}>
      <p className="text-sm">原文件会保留。可以跳过本次导入，或为新文件自动添加序号。</p>
      <div className="flex justify-end gap-2 mt-4">
        <Button data-stelaxis-cancel variant="ghost" disabled={working} onClick={()=>setPending(undefined)}>跳过</Button>
        <Button variant="primary" disabled={working} onClick={()=>void install({...pending,onConflict:'rename'})}>重命名导入</Button>
      </div>
    </Modal>}
  </div>;
}
