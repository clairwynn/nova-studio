import { useCallback, useEffect, useRef, useState } from 'react';
import { engine, failure, get, locked, makeDraft, post, studio, update,
  type Catalog, type Draft, type Form, type Host, type Initial, type Mode, type Sheet } from './state.js';
import { keepLocal, localDraft } from './localDraft.js';

const cipherHint = '本机缓存暂不可用，已保留应用内草稿';
const catalogUrl = studio + '/v3/catalog';
export function useWorkbench(host:Host) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [initial, setInitial] = useState<Initial>();
  const [draft, edit] = useState<Draft>();
  const [error, setError] = useState('');
  const [saveIssue, setSaveIssue] = useState('');
  const [reload, restart] = useState(0);
  const pending = useRef<{host:Host; scope:string; draft:Draft}|undefined>(undefined);
  const newest = useRef(0);
  const flush = useCallback(async () => {
    const next = pending.current;
    if (!next) return;
    pending.current = undefined;
    const { draft:d, scope, host:writer } = next;
    newest.current = d.updatedAt;
    const result = await Promise.allSettled([
      writer.fetchJson<{saved:boolean;updatedAt:number}>(engine+'/workbench',post(d)), keepLocal(scope,d),
    ]);
    if (newest.current !== d.updatedAt) return;
    const [server,local] = result;
    if (server.status==='rejected') setSaveIssue('应用内草稿未保存 · '+failure(server.reason));
    else if (!server.value.saved && server.value.updatedAt>d.updatedAt) setSaveIssue('已保留其他窗口的较新草稿');
    else setSaveIssue(local.status==='rejected'?cipherHint:'');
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
        const blank:Initial={scope:'',draft:null,presets:[],defaults:{
          engine:{schemaVersion:3,mode:'engine',modelPackId:'krea2',datasets:[]},script:{mode:'script',datasets:[]},
          dataset:{isReg:false,repeats:1,weight:1,resolution:[1024],captionExt:'txt'},
        }};
        setInitial(prev=>prev??blank);edit(d=>d??makeDraft(blank,model));return;
      }
      const start=await host.fetchJson<Initial>(engine+'/workbench',{signal});
      const offline=await localDraft(start.scope).catch(()=>null);
      if (signal.aborted) return;
      setInitial(start);
      const restored = offline && offline.updatedAt>(start.draft?.updatedAt??0) ? offline : start.draft;
      edit(d=>{
        const base=restored??makeDraft(start,model);
        if(!d)return base;
        if(!d.engine.config.network){
          const added=Array.isArray(d.engine.config.datasets)?d.engine.config.datasets:[];
          if(!added.length||locked(base.engine.config))return base;
          return {...base,updatedAt:Math.max(Date.now(),base.updatedAt+1),
            engine:{...base.engine,config:{...base.engine.config,datasets:added}}};
        }
        return d;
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
    if (!draft || !initial?.scope || !catalog?.engine || !draft.updatedAt || draft.updatedAt<=newest.current ||
        (initial.draft && draft.updatedAt<=initial.draft.updatedAt)) return;
    pending.current={host,scope:initial.scope,draft};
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
  const switchMode=(mode:Mode)=>mutate(d=>d.mode===mode?d:{...d,mode});
  const change=useCallback((fn:(s:Sheet)=>Sheet)=>mutate(d=>{
    const sheet=fn(d[d.mode]);
    return sheet===d[d.mode]?d:{...d,[d.mode]:sheet};
  }),[mutate]);
  const set=useCallback((key:string,next:unknown)=>change(s=>{
    if(locked(s.config)||get(s.config,key)===next)return s;
    const settings={...s.settings};
    if(key==='modelPackId'||key==='modelOverridePath'||key==='assets'){
      delete settings.evidence;
      if(key==='modelPackId')settings.assets={};
    }
    if(key==='initWeightsPath'||key==='resumeStatePath'){
      delete settings.initSha256;delete settings.handoff;
    }
    return {config:update(s.config,key,next),settings};
  }),[change]);
  const sheet=draft?.[draft.mode];
  const form:Form|undefined=sheet&&initial&&draft&&catalog?{
    mode:draft.mode,sheet,catalog,defaults:initial.defaults,host,change,set,
    options: next=>change(s=>({...s,settings:{...s.settings,...next}})),
    disabled:locked(sheet.config),
  }:undefined;
  return {draft,form,initial,error,saveIssue,catalog,switchMode,mutate,flush,change,retry:()=>restart(n=>n+1),
    replace:(mode:Mode,s:Sheet)=>mutate(d=>({...d,mode,[mode]:s})),
    updateShelf:(presets:Initial['presets'])=>setInitial(s=>s?{...s,presets}:s)};
}
