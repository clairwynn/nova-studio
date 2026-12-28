import { useEffect, useRef } from 'react';
import { datasetId, engineId, failure, locked, post, rows, studio, value, type Form, type Mode, type Settings, type Sheet } from './state.js';

interface Entry {
  form?:Form;
  switchSheet:(mode:Mode,sheet:Sheet)=>void;
  show:(step:number)=>void;
  monitor:(id:string)=>void;
  drafts?:{engine:Sheet;script:Sheet};
}
export function useEntry({form,switchSheet,show,monitor,drafts}:Entry){
  const host=form?.host;
  const latest=useRef('');
  const params=new URLSearchParams(window.location.search||window.location.hash.split('?')[1]||'');
  const incoming=host?.handoff;
  const key=incoming?String(incoming.id)+'-'+incoming.kind:params.toString();
  useEffect(()=>{
    if(!key){latest.current='';return;}
    if(!form||!drafts||!host||latest.current===key)return;
    const {catalog}=form;
    const request=new AbortController(),signal=request.signal;
    const p=incoming?.payload??{};
    const kind=incoming?.kind;
    const engine=drafts.engine;
    function check(sheet:Sheet){
      if(locked(sheet.config))throw new Error('当前源码已锁定，请先解除锁定');
    }
    const apply=async()=>{
      const run=kind==='spotlight.run'?value(p.runId):params.get('runId');
      if(run){monitor(run);return;}
      const id=kind==='spotlight.dataset'?value(p.datasetId):params.get('dataset');
      if(id){
        const provider=value(p.providerId)||datasetId;
        const record=catalog.albums.find(x=>x.id===id&&x.provider===provider);
        if(!record||record.broken)throw new Error('该相册已不可用');
        check(form.sheet);
        const selected=rows(form.sheet.config.datasets);
        if(selected.some(d=>d.id)&&form.sheet.settings.datasetProviderId!==provider)throw new Error('当前已使用其他相册插件');
        if(!selected.some(d=>d.id===id))form.change(s=>({
          config:{...s.config,datasets:[...selected,{...form.defaults.dataset,id}]},settings:{...s.settings,datasetProviderId:provider},
        }));
        show(0);return;
      }
      if(kind==='checkpoint'){
        check(engine);
        const path=value(p.path),sha256=value(p.sha256);
        if(!path||!/^[a-f0-9]{64}$/.test(sha256))throw new Error('权重缺少有效的文件摘要');
        const valid=await host.fetchJson<{path:string;sha256:string}>(studio+'/v3/check-weight',{...post({path,sha256}),signal});
        if(signal.aborted)return;
        const same=(!p.modelPackId||engine.config.modelPackId===p.modelPackId);
        const chosen=!same&&catalog.packs.some(pack=>pack.id===p.modelPackId)?p.modelPackId:engine.config.modelPackId;
        switchSheet('engine',{config:{...engine.config,modelPackId:chosen,resumeStatePath:'',initWeightsPath:valid.path,
          ...(!same?{modelOverridePath:'',assets:[],packOptions:{}}:{})},settings:{...engine.settings,
          handoff:undefined,initSha256:valid.sha256,...(!same?{evidence:undefined,favorite:undefined,assets:{}}:{})}});
        show(1);return;
      }
      const storageFavorite=params.get('storageFavorite');
      if(storageFavorite){
        check(engine);
        if(!catalog.storage)throw new Error('存储插件未启用');
        const favorite=await host.fetchJson<Settings['favorite']>(studio+'/v3/favorite',{
          ...post({storageFavorite,storageFavoriteIdentity:params.get('storageFavoriteIdentity')}),signal,
        });
        if(signal.aborted)return;
        switchSheet('engine',{...engine,settings:{...engine.settings,favorite,evidence:undefined}});
        show(1);return;
      }
      if(kind==='spotlight.profile'){
        check(engine);
        if(p.engineId!==engineId||!catalog.packs.some(pack=>pack.id===p.profileId))throw new Error('所选模型包不可用');
        switchSheet('engine',{config:{...engine.config,modelPackId:p.profileId,modelOverridePath:'',assets:[],packOptions:{}},
          settings:{...engine.settings,assets:{},evidence:undefined,favorite:undefined}});
        show(1);
      }
    };
    void apply().then(()=>{if(!signal.aborted)latest.current=key;}).catch(e=>{
      if(!signal.aborted){latest.current=key;host.toast('warning','未能带入训练',failure(e));}
    });
    return ()=>request.abort();
  },[key,host,!!drafts]);
}
