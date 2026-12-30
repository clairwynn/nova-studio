import React,{useEffect,useRef,useState} from 'react';
import type { ModelPackMeta } from '@stelaxis/plugin-sdk';
import { Badge, Button, Select } from '@stelaxis/ui';
import { border, quiet, red } from './Controls.js';
import { CloudCatalogPicker } from './CloudCatalogPicker.js';
import {
  componentRows, fileSize, fitsFavorite, placeLabels, type CachedSourceInfo, type CloudChoice, type CloudReceipt,
  type Component, type FavoriteSource, type SourcePlace,
} from './modelSources.js';
import { packVersions, versionNotice } from '../v3/modelVersions.js';
import { canonicalModelRole, modelRoleValue, normalizeModelRoles } from '../v3/modelRoles.js';
import { engine, failure, locked, post, studio, type Form } from './state.js';

const choiceId=(choice?:CloudChoice)=>choice?.kind==='declared_repo'?'pack':
  choice?.kind==='storage_favorite'?'favorite-'+choice.id:choice?.kind==='catalog_file'?'catalog':'';

function resolvePlace(
  current:CloudChoice|undefined,favorite:FavoriteSource|undefined,component:Component,cached:CachedSourceInfo[],
):SourcePlace{
  if(!current)return 'cloud';
  if(current.kind==='storage_favorite')return favorite?.place??'cloud';
  const repo=current.kind==='catalog_file'?current.repo:component.repoOrUrl??'';
  const rev=current.kind==='catalog_file'?current.revision:component.revision??'main';
  const file=current.kind==='catalog_file'?current.filename:component.filename??'';
  const hit=cached.find(row=>repo&&row.repoOrUrl===repo&&(!row.revision||row.revision===rev)&&(!file||!row.filename||row.filename===file));
  return hit?.place??'cloud';
}

export function CloudModelBinding({form,pack}:{form:Form;pack:ModelPackMeta}){
  const {host,sheet:{settings},disabled}=form;
  const [favorites,setFavorites]=useState<FavoriteSource[]>([]);
  const [cached,setCached]=useState<CachedSourceInfo[]>([]);
  const [loading,load]=useState(false);
  const [listError,listProblem]=useState('');
  const [problem,report]=useState('');
  const [busy,wait]=useState(false);
  const [picker,browse]=useState<Component>();
  const [variant,version]=useState(settings.evidence?.variant??'');
  const [derivative,kind]=useState(settings.evidence?.derivative??'original');
  const [attempt,refresh]=useState(0);
  const controller=useRef<AbortController|undefined>(undefined);
  const sources=settings.modelSources??{};
  const components=componentRows(pack);
  const variants=Object.entries(packVersions(pack,pack.family));
  const selectedVariant=variant||(variants.length===1?variants[0]![0]:'');
  const caution=versionNotice(pack.family,selectedVariant);
  useEffect(()=>{
    if(!form.catalog.storage)return;
    const task=new AbortController();load(true);listProblem('');
    void host.fetchJson<{items:FavoriteSource[];cached?:CachedSourceInfo[]}>(studio+'/v3/model-sources',{signal:task.signal}).then(result=>{
      if(!task.signal.aborted){setFavorites(result.items);setCached(result.cached??[]);}
    }).catch(e=>{if(!task.signal.aborted)listProblem(failure(e));}).finally(()=>{if(!task.signal.aborted)load(false);});
    return ()=>task.abort();
  },[host,form.catalog.storage,attempt]);
  useEffect(()=>()=>controller.current?.abort(),[]);

  const invalidate=()=>form.change(sheet=>locked(sheet.config)?sheet:{...sheet,settings:{...sheet.settings,evidence:undefined,modelComponents:undefined}});
  const change=(role:string,choice?:CloudChoice)=>{
    report('');
    form.change(sheet=>{
      if(locked(sheet.config)||sheet.config.modelPackId!==pack.id||sheet.settings.modelSourceMode!=='cloud')return sheet;
      const next={...sheet.settings.modelSources};
      const otherPrimary=role==='repo'?'transformer':role==='transformer'?'repo':undefined;
      for(const key of Object.keys(next)){
        const canonical=canonicalModelRole(key);
        if(canonical===role||choice&&canonical===otherPrimary)delete next[key];
      }
      if(choice)next[role]=choice;
      return {...sheet,settings:{...sheet.settings,modelSources:next,evidence:undefined,modelComponents:undefined}};
    });
  };
  const confirm=async()=>{
    if(disabled||busy||!selectedVariant)return;
    const task=new AbortController();controller.current=task;wait(true);report('');
    try{
      const requestedSources=normalizeModelRoles(sources);
      const result=await host.fetchJson<CloudReceipt>(engine+'/models/confirm-cloud',{
        ...post({modelPackId:pack.id,variant:selectedVariant,derivative,accepted:true,sources:requestedSources}),signal:task.signal,
      });
      if(task.signal.aborted)return;
      if(!result.evidence?.proofId||result.evidence.modelPackId!==pack.id||result.evidence.variant!==selectedVariant||
        result.evidence.derivative!==derivative||!(/^[a-f0-9]{64}$/iu.test(result.evidence.sha256))){
        throw new Error('返回的模型凭证与当前选择不一致');
      }
      form.change(sheet=>{
        if(locked(sheet.config)||sheet.config.modelPackId!==pack.id||sheet.settings.modelSourceMode!=='cloud')return sheet;
        const pendingAssets={...sheet.settings.pendingAssets};
        for(const [role,pending] of Object.entries(pendingAssets)){
          const file=modelRoleValue(result.components,canonicalModelRole(role))?.filename;
          if(file&&pending&&file.split('/').at(-1)?.toLowerCase()===pending.toLowerCase())delete pendingAssets[role];
        }
        return {config:{...sheet.config,modelOverridePath:'',assets:[]},settings:{...sheet.settings,
          assets:{},pendingAssets,favorite:undefined,modelComponents:result.components,modelSources:result.sources??requestedSources,evidence:result.evidence}};
      });
    }catch(e){if(!task.signal.aborted)report(failure(e));}
    finally{if(!task.signal.aborted)wait(false);}
  };
  if(!form.catalog.storage)return <p className="text-sm" style={quiet}>
    云端模型需要存储插件。 <Button size="sm" onClick={()=>host.navigate('/plugins')}>前往插件</Button>
  </p>;
  return <div className="space-y-4">
    {listError&&<div role="alert" className="flex items-center justify-between gap-2 text-xs" style={red}>
      {listError}<Button size="sm" disabled={loading} onClick={()=>refresh(n=>n+1)}>刷新收藏</Button>
    </div>}
    {components.map(component=>{
      const current=modelRoleValue(sources,component.role);
      const options=favorites.filter(source=>fitsFavorite(component,source,pack));
      const favorite=current?.kind==='storage_favorite'?options.find(source=>source.id===current.id):undefined;
      const inspected=modelRoleValue(settings.modelComponents,component.role);
      const display=inspected?.filename??(current?.kind==='catalog_file'?current.filename:favorite?.filename??component.filename);
      const size=fileSize(inspected?.bytes??favorite?.bytes??component.bytes);
      const precision=inspected?.precision??favorite?.precision??component.precision;
      const place=resolvePlace(current,favorite,component,cached);
      return <div key={component.role} className="rounded-xl border p-3 space-y-2" style={border}>
        <div className="flex gap-2 items-center flex-wrap">
          <strong className="text-sm">{component.label}</strong>
          {precision&&<Badge>{precision.toUpperCase()}{inspected?.precision?'':' · 声明'}</Badge>}
          {size&&<span className="text-xs" style={quiet}>{size}</span>}
          {current&&<Badge tone={place==='cloud'?'neutral':'success'}>{placeLabels[place]}</Badge>}
        </div>
        {(display||component.architecture)&&<p className="text-xs break-all" style={quiet}>
          {[display,inspected?.architecture??favorite?.architecture??component.architecture].filter(Boolean).join(' · ')}
        </p>}
        <div className="flex items-center gap-2">
          <Select aria-label={component.label+'来源'} value={choiceId(current)} disabled={disabled||busy} onChange={e=>{
            const next=e.target.value;
            if(next==='pack'){change(component.role,{kind:'declared_repo'});return;}
            const picked=options.find(source=>'favorite-'+source.id===next);
            if(picked){change(component.role,{kind:'storage_favorite',id:picked.id,identity:picked.identity});return;}
            if(!next)change(component.role);
          }}>
            <option value="">未选择</option>
            {component.declared&&<option value="pack">模型包仓库文件</option>}
            {current?.kind==='catalog_file'&&<option value="catalog">{current.repo} · {current.revision}</option>}
            {current?.kind==='storage_favorite'&&!favorite&&<option value={choiceId(current)}>已登记来源待复检</option>}
            {options.map(source=><option key={source.id} value={'favorite-'+source.id}>{source.name} · {source.revision}</option>)}
          </Select>
          {component.role!=='repo'&&<Button size="sm" disabled={disabled||busy} onClick={()=>browse(component)}>浏览仓库</Button>}
        </div>
      </div>;
    })}
    <div className="flex gap-2 flex-wrap items-center">
      <Select aria-label="云端权重版本" value={selectedVariant} disabled={disabled||busy} onChange={e=>{version(e.target.value);invalidate();}}>
        <option value="">选择权重版本</option>{variants.map(([id,label])=><option key={id} value={id}>{label}</option>)}
      </Select>
      <Select aria-label="云端权重来源关系" value={derivative} disabled={disabled||busy} onChange={e=>{kind(e.target.value);invalidate();}}>
        <option value="original">原版</option><option value="finetune">同架构特调</option><option value="merge">同架构合并</option>
      </Select>
      <Button variant="primary" disabled={disabled||busy||!Object.keys(sources).length||!selectedVariant} onClick={()=>void confirm()}>
        {busy?'核对中…':'核对云端组件'}
      </Button>
      {busy&&<Button onClick={()=>{controller.current?.abort();wait(false);}}>取消</Button>}
      {settings.evidence&&<Badge tone="success">云端来源已确认</Badge>}
    </div>
    {(!Object.keys(sources).length||!selectedVariant)&&<p className="text-xs" style={quiet}>{[
      !Object.keys(sources).length?'待选择至少一个云端组件':'',!selectedVariant?'待选权重版本':'',
    ].filter(Boolean).join(' · ')}</p>}
    {Object.values(sources).some(choice=>choice.kind==='catalog_file'&&choice.requiresAuth||
      choice.kind==='storage_favorite'&&favorites.find(f=>f.id===choice.id)?.requiresAuth)&&
      <p className="text-xs" style={quiet}>受限仓库仅使用官方源，不通过镜像发送凭据。</p>}
    {caution&&<p className="text-xs" style={quiet}>{caution.fact}</p>}
    {problem&&<p role="alert" style={red}>{problem}</p>}
    {picker&&<CloudCatalogPicker host={host} component={picker} close={()=>browse(undefined)} choose={choice=>{change(picker.role,choice);browse(undefined);}}/>}
  </div>;
}
