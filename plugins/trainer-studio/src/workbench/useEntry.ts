import type { RunRecord, TrainingHandoff } from '@stelaxis/plugin-sdk';
import { restoreSheet } from './restore.js';
import { albumProblem } from './DatasetStep.js';
import { useEffect, useRef } from 'react';
import { datasetId, engineId, failure, locked, post, rows, studio, value, type Form, type Mode, type Settings, type Sheet } from './state.js';

interface Entry {
  form?:Form;
  switchSheet:(mode:Mode,sheet:Sheet)=>void;
  show:(step:number)=>void;
  monitor:(id:string)=>void;
  drafts?:{engine:Sheet;script:Sheet};
}
export function useEntry(entry:Entry){
  const {form,drafts}=entry;
  const latestEntry=useRef(entry);latestEntry.current=entry;
  const host=form?.host;
  const latest=useRef('');
  const params=new URLSearchParams(window.location.search);
  for(const [k,v] of new URLSearchParams(window.location.hash.split('?')[1]||''))params.set(k,v);
  const incoming=host?.handoff;
  const key=incoming?String(incoming.id)+'-'+incoming.kind:params.toString();
  useEffect(()=>{
    if(!key){latest.current='';return;}
    const {form,drafts,switchSheet,show,monitor}=latestEntry.current;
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
        const provider=value(p.providerId)||params.get('providerId')||datasetId;
        const record=catalog.albums.find(x=>x.id===id&&x.provider===provider);
        if(!record)throw new Error('该相册已不可用');
        const pack=catalog.packs.find(item=>item.id===form.sheet.config.modelPackId);
        if(form.mode==='engine'&&(pack?.modality==='video'||pack?.modality==='edit')){
          throw new Error('当前训练传输尚未支持'+(pack.modality==='video'?'视频':'配对')+'模型包的数据');
        }
        const issue=albumProblem(record,{mode:form.mode,modality:pack?.modality});
        if(issue)throw new Error(issue);
        check(form.sheet);
        const selected=rows(form.sheet.config.datasets);
        if(selected.some(d=>d.id)&&form.sheet.settings.datasetProviderId!==provider)throw new Error('当前已使用其他相册插件');
        const {resolution:_resolution,...defaults}=form.defaults.dataset;
        if(!selected.some(d=>d.id===id))form.change(s=>locked(s.config)?s:({
          config:{...s.config,datasets:[...rows(s.config.datasets),{...defaults,id}]},settings:{...s.settings,datasetProviderId:provider},
        }));
        show(0);return;
      }
      if(kind==='checkpoint'){
        check(engine);
        const path=value(p.path),sha256=value(p.sha256);
        if(!path||!/^[a-f0-9]{64}$/.test(sha256))throw new Error('权重缺少有效的文件摘要');
        if(p.resumeStatePath!==undefined){
          const state=value(p.resumeStatePath),artifactId=value(p.id);
          if(!state||!artifactId)throw new Error('缺少完整断点成品编号');
          const bound=await host.fetchJson<{runId:string;handoff:TrainingHandoff}>(studio+'/v3/artifact-resume',{
            ...post({id:artifactId,path,sha256,resumeStatePath:state,modelPackId:value(p.modelPackId)||undefined}),signal,
          });
          const {run}=await host.fetchJson<{run:RunRecord}>('/api/core/runs/'+encodeURIComponent(bound.runId),{signal});
          const restored=await restoreSheet(host,catalog,run,'resumeStatePath');
          signal.throwIfAborted();
          if(!catalog.packs.some(pack=>pack.id===restored.sheet.config.modelPackId))throw new Error('所需模型包未安装');
          const {sheet}=restored;
          switchSheet('engine',{config:{...sheet.config,resumeStatePath:bound.handoff.state?.path},
            settings:{...sheet.settings,handoff:bound.handoff,handoffArtifactId:artifactId}});
          show(1);return;
        }
        const valid=await host.fetchJson<{path:string;sha256:string}>(studio+'/v3/check-weight',{...post({path,sha256}),signal});
        if(signal.aborted)return;
        const same=(!p.modelPackId||engine.config.modelPackId===p.modelPackId);
        const chosen=value(p.modelPackId)||value(engine.config.modelPackId);
        if(!catalog.packs.some(pack=>pack.id===chosen))throw new Error('该断点所需模型包未安装 · '+chosen);
        switchSheet('engine',{config:{...engine.config,modelPackId:chosen,resumeStatePath:'',initWeightsPath:valid.path,
          ...(!same?{modelOverridePath:'',assets:[],packOptions:{}}:{})},settings:{...engine.settings,
          handoff:undefined,handoffArtifactId:undefined,initSha256:valid.sha256,...(!same?{evidence:undefined,favorite:undefined,assets:{},modelSources:undefined,modelComponents:undefined}:{})}});
        show(1);return;
      }
      const storageFavorite=params.get('storageFavorite');
      if(storageFavorite){
        check(engine);
        if(!catalog.storage)throw new Error('存储插件未启用');
        const identity=params.get('storageFavoriteIdentity')||'';
        if(!identity)throw new Error('收藏来源缺少版本摘要');
        const favorite=await host.fetchJson<NonNullable<Settings['favorite']>&{role?:string}>(studio+'/v3/favorite',{
          ...post({storageFavorite,storageFavoriteIdentity:identity}),signal,
        });
        if(signal.aborted)return;
        const role=favorite.role==='repo'?'repo':favorite.role==='unet'?'unet':'transformer';
        switchSheet('engine',{config:{...engine.config,modelOverridePath:'',assets:[]},settings:{...engine.settings,assets:{},favorite:undefined,evidence:undefined,modelSourceMode:'cloud',
          modelSources:{[role]:{kind:'storage_favorite',id:favorite.id,identity:favorite.identity}},modelComponents:undefined}});
        show(1);return;
      }
      if(kind==='spotlight.profile'){
        check(engine);
        if(p.engineId!==engineId||!catalog.packs.some(pack=>pack.id===p.profileId))throw new Error('所选模型包不可用');
        switchSheet('engine',{config:{...engine.config,modelPackId:p.profileId,modelOverridePath:'',assets:[],packOptions:{}},
          settings:{...engine.settings,assets:{},evidence:undefined,favorite:undefined,modelSources:undefined,modelComponents:undefined}});
        show(1);
      }
    };
    const finish=()=>{
      if(signal.aborted)return;
      latest.current=key;
      if(incoming)return;
      const url=new URL(window.location.href);
      const [hash,query='']=url.hash.split('?');
      const hashParams=new URLSearchParams(query);
      const cleanup=params.has('dataset')?['runId','dataset','providerId','storageFavorite','storageFavoriteIdentity']:
        ['runId','dataset','storageFavorite','storageFavoriteIdentity'];
      for(const name of cleanup){
        url.searchParams.delete(name);hashParams.delete(name);
      }
      url.hash=hash+(hashParams.size?'?'+hashParams.toString():'');
      window.history.replaceState(window.history.state,'',url);
    };
    void apply().then(finish).catch(e=>{
      if(!signal.aborted){finish();host.toast('warning','未能带入训练',failure(e));}
    });
    return ()=>request.abort();
  },[key,incoming,host,form?.catalog,!!drafts]);
}
