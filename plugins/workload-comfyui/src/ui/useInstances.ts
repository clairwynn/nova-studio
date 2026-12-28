import {useCallback,useEffect,useMemo,useRef,useState} from 'react';
import type {CacheMode,PluginClientHost} from '@stelaxis/plugin-sdk';
import type {Fleet} from '../fleet.js';
import {isComfyPluginAvailable} from './useComfyLinkedSelection.js';

export type Instance=ReturnType<Fleet['list']>[number];
export type Backup=NonNullable<Instance['backup']>;
export interface SnapshotSummary{
  lock:string;created:number;mode:CacheMode;commit:string;bytes?:number;packages:number;
}
type State={instances:Instance[];cacheMode:CacheMode};
export const modeNames={ephemeral:'仅本次会话',local:'本机缓存',remote_drive:'挂载云盘缓存'};
export const size=(n?:number|null)=>n==null?'未知':n===0?'0 GiB':n<1024**2?Math.ceil(n/1024)+' KiB':
  n<1024**3?(n/1024**2).toFixed(1)+' MiB':(n/1024**3).toFixed(2)+' GiB';
export const errorText=(err:unknown)=>err instanceof Error?err.message:'请求未完成';
export function useInstances(host:PluginClientHost,pluginId:string){
  const [state,change]=useState<State>({instances:[],cacheMode:'ephemeral'});
  const [chosen,choose]=useState<string>();
  const [launcher,showLauncher]=useState(false);
  const [snapshots,setSnapshots]=useState<SnapshotSummary[]>([]);
  const [error,setError]=useState('');
  const seq=useRef(0);
  const root='/api/plugins/'+pluginId;
  const api=useMemo(()=>({
    host,root,
    get:<T>(route:string,signal?:AbortSignal)=>host.fetchJson<T>(root+route,{signal}),
    post:<T>(route:string,data:unknown={},signal?:AbortSignal)=>
      host.fetchJson<T>(root+route,{method:'POST',body:JSON.stringify(data),signal}),
  }),[root,host]);
  const refresh=useCallback(async(full=false)=>{
    const token=++seq.current;
    if(!isComfyPluginAvailable(host,pluginId))return;
    try{
      const result=await api.get<State>('/instances');
      if(token!==seq.current)return;
      change(result);setError('');
      if(full){
        const data=await api.get<{snapshots:SnapshotSummary[]}>('/snapshots');
        if(token===seq.current)setSnapshots(data.snapshots);
      }
    }catch(e){if(token===seq.current)setError(errorText(e));}
  },[host,pluginId,api]);
  useEffect(()=>{
    void refresh(true);
    let job:ReturnType<typeof setTimeout>|undefined,full=false;
    const unsubscribe=host.subscribe(ev=>{
      const reset=ev.type==='settings.changed'||ev.type==='plugin.changed'||ev.type==='comfyui.ready';
      if(!reset&&ev.type!=='comfyui.instance.changed'&&ev.type!=='comfyui.disk'&&ev.type!=='comfyui.backup.status'&&
         !(ev.type==='run.updated'&&ev.run.pluginId===pluginId))return;
      full||=reset;
      job??=setTimeout(()=>{job=undefined;void refresh(full);full=false;},90);
    });
    return ()=>{unsubscribe();++seq.current;clearTimeout(job);};
  },[refresh,host,pluginId]);
  const open=(id:string)=>{choose(id);showLauncher(false);};
  const active=state.instances.filter(i=>i.status!=='failed');
  const failed=state.instances.filter(i=>i.status==='failed');
  const selected=launcher?undefined:state.instances.find(i=>i.id===chosen)??active[0];
  function started(result:{run:{id:string};localPort?:number},requested?:number){
    if(requested&&result.localPort&&result.localPort!==requested)
      host.toast('info','原端口已占用','已改用 127.0.0.1:'+result.localPort);
    open(result.run.id);void refresh(true);
  }
  return {api,selected,active,failed,open,started,showLauncher,refresh,error,snapshots,mode:state.cacheMode};
}
export type FleetApi=ReturnType<typeof useInstances>['api'];
