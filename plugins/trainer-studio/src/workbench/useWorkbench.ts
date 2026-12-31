import { useCallback, useEffect, useRef, useState } from 'react';
import { engine, failure, get, locked, makeDraft, post, rows, studio, update,
  type Catalog, type Data, type Draft, type Form, type Host, type Initial, type Mode, type Sheet } from './state.js';
import { keepLocal, localDraft } from './localDraft.js';

const cipherHint = '本机缓存暂不可用，已保留应用内草稿';
const offlineScope='workbench-offline-v3';
const lastScopeKey='stelaxis-train-workbench-scope';
const catalogUrl = studio + '/v3/catalog';
function moveDatasets(destination:Sheet,source:Sheet):Sheet {
  if(locked(destination.config)||locked(source.config))return destination;
  const nextDatasets=structuredClone(source.config.datasets);
  let config:Data={...destination.config,datasets:nextDatasets};
  if(config.validationDataset&&!rows(nextDatasets).some(item=>item.id===config.validationDataset&&!item.isReg)){
    config={...config,validationDataset:''};
  }
  return {config,settings:{...destination.settings,datasetProviderId:source.settings.datasetProviderId}};
}
export function useWorkbench(host:Host) {
  const [catalog, setCatalog] = useState<Catalog>();
  const rememberMinimum = useCallback((providerId:string, minimum:number)=>{
    setCatalog(previous=>{
      const provider=previous?.providers.find(p=>p.id===providerId);
      if(!previous||!provider||provider.defaultMinVramMib===minimum)return previous;
      return {...previous,providers:previous.providers.map(p=>p.id===providerId?{...p,defaultMinVramMib:minimum}:p)};
    });
  },[]);
  const [initial, setInitial] = useState<Initial>();
  const [draft, edit] = useState<Draft>();
  const [error, setError] = useState('');
  const [saveIssue, setSaveIssue] = useState('');
  const [unprotected, protectOnExit] = useState(false);
  const [conflict,setConflict]=useState(false);
  const fromServer=useRef(false);
  const [reload, restart] = useState(0);
  const pending = useRef<{host:Host; scope:string; online:boolean; draft:Draft}|undefined>(undefined);
  const newest=useRef<{key:string;version:number}|undefined>(undefined);
  const flush = useCallback(async () => {
    const next = pending.current;
    if (!next) return;
    pending.current = undefined;
    const { draft:d, scope, online, host:writer } = next;
    const ticket={key:scope+'|'+online,version:d.updatedAt};
    newest.current=ticket;
    const result = await Promise.allSettled([
      online?writer.fetchJson<{saved:boolean;updatedAt:number}>(engine+'/workbench',post(d)):Promise.resolve(undefined),
      keepLocal(online?scope:offlineScope,d),
    ]);
    if (newest.current !== ticket) return;
    const [server,local] = result;
    const newer=server.status==='fulfilled'&&!!server.value&&!server.value.saved&&server.value.updatedAt>d.updatedAt;
    // A rejected browser cache write is safe only when the app persisted this draft.
    const persisted=server.status==='fulfilled'&&server.value?.saved===true&&server.value.updatedAt===d.updatedAt;
    protectOnExit(!persisted&&local.status==='rejected');
    setConflict(newer);
    if(server.status==='rejected'){
      const detail=failure(server.reason);
      const problem=detail==='训练引擎操作未完成'?'请检查存储空间和数据目录的写入权限':detail;
      const status=local.status==='rejected'?'草稿未保存，请先保留此页面':'应用内草稿未保存，本机留有缓存';
      setSaveIssue(status+'。'+problem+'。修改训练配置后会再次保存。');
    }
    else if(newer)setSaveIssue('另一个窗口保存了更新的草稿');
    else setSaveIssue(local.status==='rejected'?(persisted?cipherHint:'本机草稿未保存 · '+failure(local.reason)):'');
  },[]);
  useEffect(()=>{
    const away=()=>{void flush();};
    const hide=()=>{if(document.visibilityState==='hidden')away();};
    window.addEventListener('pagehide',away);
    document.addEventListener('visibilitychange',hide);
    return ()=>{window.removeEventListener('pagehide',away);document.removeEventListener('visibilitychange',hide);away();};
  },[flush]);
  useEffect(()=>{
    const request = new AbortController();
    const signal=request.signal;
    let seq=0;
    setError('');
    const readCatalog=()=>host.fetchJson<Catalog>(catalogUrl,{...post(),signal});
    async function boot(){
      const model=await readCatalog();
      if (signal.aborted) return;
      setCatalog(model);
      if (!model.engine) {
        const blank:Initial={scope:offlineScope,draft:null,presets:[],defaults:{
          engine:{schemaVersion:3,mode:'engine',modelPackId:'krea2',datasets:[]},script:{mode:'script',datasets:[]},
          dataset:{isReg:false,repeats:1,weight:1,resolution:[1024],captionExt:'txt'},
        }};
        let priorScope='';
        try{priorScope=localStorage.getItem(lastScopeKey)??'';}catch{}
        const candidates=await Promise.all([localDraft(offlineScope).catch(()=>null),
          priorScope?localDraft(priorScope).catch(()=>null):Promise.resolve(null)]);
        const offline=candidates.filter((d):d is Draft=>!!d).sort((a,b)=>b.updatedAt-a.updatedAt)[0];
        if(signal.aborted)return;
        setInitial(prev=>prev??blank);edit(d=>d??offline??makeDraft(blank,model));return;
      }
      const start=await host.fetchJson<Initial>(engine+'/workbench',{signal});
      const offline=await Promise.all([localDraft(start.scope).catch(()=>null),localDraft(offlineScope).catch(()=>null)]);
      if (signal.aborted) return;
      setInitial(start);
      try{localStorage.setItem(lastScopeKey,start.scope);}catch{}
      const force=fromServer.current;
      fromServer.current=false;
      if(force){pending.current=undefined;newest.current=undefined;setConflict(false);setSaveIssue('');protectOnExit(false);}
      edit(current=>{
        const recent=[start.draft,...(force?[]:[current,...offline])]
          .filter((draft):draft is Draft=>!!draft).sort((a,b)=>b.updatedAt-a.updatedAt)[0];
        if(recent?.engine.config.network)return recent;
        const base=makeDraft(start,model);
        if(!recent||!recent.updatedAt)return base;
        return {...base,updatedAt:recent.updatedAt,mode:recent.mode,
          engine:moveDatasets(base.engine,recent.engine),script:moveDatasets(base.script,recent.script)};
      });
    }
    void boot().catch(e=>{if(!signal.aborted)setError(failure(e));});
    const stop=host.subscribe(event=>{
      if(!['dataset.changed','train.model_pack.changed','plugin.changed','storage.cache.changed'].includes(event.type))return;
      const key=++seq;
      void readCatalog().then(model=>{
        if (signal.aborted||seq!==key) return;
        setCatalog(prev=>{
          if (prev&&!prev.engine&&model.engine) queueMicrotask(()=>restart(n=>n+1));
          return model;
        });
      }).catch(()=>undefined);
    });
    return ()=>{ request.abort(); stop(); };
  },[host,reload]);
  useEffect(()=>{
    if(!draft||!initial?.scope||!catalog||!draft.updatedAt)return;
    const {scope}=initial, online=catalog.engine&&scope!==offlineScope;
    if(online&&initial.draft&&draft.updatedAt<=initial.draft.updatedAt)return;
    if(newest.current?.key===scope+'|'+online&&draft.updatedAt<=newest.current.version)return;
    pending.current={host,scope,online,draft};
    const timer=setTimeout(()=>{ void flush(); },400);
    return ()=>clearTimeout(timer);
  },[draft,host,initial,flush,catalog?.engine]);
  const mutate = useCallback((fn:(old:Draft)=>Draft)=>{
    edit(old=>{
      if (!old) return old;
      const next=fn(old);
      return old===next?old:{...next,updatedAt:Math.max(Date.now(),old.updatedAt+1)};
    });
  },[]);
  const switchMode=(mode:Mode)=>mutate(d=>d.mode===mode?d:{...d,mode,[mode]:moveDatasets(d[mode],d[d.mode])});
  const change=useCallback((fn:(s:Sheet)=>Sheet)=>mutate(d=>{
    const sheet=fn(d[d.mode]);
    return sheet===d[d.mode]?d:{...d,[d.mode]:sheet};
  }),[mutate]);
  const set=useCallback((key:string,next:unknown)=>change(s=>{
    if(locked(s.config)||get(s.config,key)===next)return s;
    const settings={...s.settings};
    if(key==='modelPackId'||key==='modelOverridePath'||key==='assets'){
      delete settings.evidence;
      if(key==='modelPackId'){
        settings.assets={};delete settings.modelSources;delete settings.modelComponents;delete settings.favorite;
      }
    }
    if(key==='initWeightsPath'||key==='resumeStatePath'){
      delete settings.initSha256;delete settings.handoff;
    }
    let config=update(s.config,key,next);
    if(key==='saving.ema.enabled'&&next===false&&get(s.config,'sampling.useEma')===true){
      config=update(config,'sampling.useEma',false);
    }
    if(key==='scheduler.type'&&next==='constant') {
      config=update(update(config,'scheduler.warmupSteps',0),'scheduler.warmupRatio',null);
    }
    if(key==='datasets'&&config.validationDataset&&!rows(next).some(item=>item.id===config.validationDataset&&!item.isReg)) {
      config=update(config,'validationDataset','');
    }
    return {config,settings};
  }),[change]);
  const sheet=draft?.[draft.mode];
  const form:Form|undefined=sheet&&initial&&draft&&catalog?{
    mode:draft.mode,sheet,catalog,defaults:initial.defaults,host,change,set,
    options: next=>change(s=>({...s,settings:{...s.settings,...next}})),
    disabled:locked(sheet.config),
  }:undefined;
  return {draft,form,initial,error,saveIssue,conflict,unprotected,loadLatest:()=>{fromServer.current=true;restart(n=>n+1);},catalog,switchMode,mutate,flush,change,rememberMinimum,retry:()=>restart(n=>n+1),
    replace:(mode:Mode,s:Sheet)=>mutate(d=>({...d,mode,[mode]:s})),
    updateShelf:(presets:Initial['presets'])=>setInitial(s=>s?{...s,presets}:s)};
}
