import React, { useEffect, useRef, useState } from 'react';
import { Check, FolderOpen, FolderPlus, Images, Plus, X } from 'lucide-react';
import { Badge, Button, Card, Input, Select, StatusDot } from '@stelaxis/ui';
import { mediaPackIssue } from '../datasetModes.js';
import { datasetId, failure, locked, plug, post, rows, studio, value, type Album, type Data, type Form } from './state.js';

const muted = { color:'var(--stelaxis-text-secondary)' };
interface Review {name:string;images?:number;videos?:number;pairs?:number;unpaired?:number;missing?:number;corrupted?:number;
  small?:number;transparent?:number;resolution?:string;bytes?:number;symlinks?:number;truncated?:boolean}
export const normalizedPath=(path:string)=>path.trim().replace(/\\/gu,'/').replace(/\/+/gu,'/').replace(/\/+$/u,'').toLocaleLowerCase();
export interface AlbumCheckOptions { mode?:Form['mode']; modality?:'image'|'video'|'edit'; issue?:string }
export function albumProblem(a:Album,opts?:AlbumCheckOptions){
  if(a.broken)return '源路径已失效';
  if(opts?.mode==='script')return !(a.images||a.videos)?'相册没有有效素材':'';
  if(opts?.issue)return opts.issue;
  if(opts?.modality==='video')return a.paired||a.images||!a.videos?'请选择纯视频相册':
    a.clips?'请先将片段另存为独立视频':a.corrupted?'相册含损坏视频':'';
  if(opts?.modality==='edit')return a.videos||!a.images||!a.paired||a.unpaired||a.pairs!==undefined&&a.pairs!==a.images?
    '请选择完整的源图与目标图配对相册':a.corrupted?'相册含损坏图片':'';
  return a.paired?'相册包含配对素材':a.videos?'相册包含视频':!a.images?'相册没有有效图片':'';
}
const edge = { borderColor:'var(--stelaxis-border)' };
export function albumOptions(form:Form):AlbumCheckOptions{
  const pack=form.catalog.packs?.find(item=>item.id===form.sheet.config.modelPackId);
  return {mode:form.mode,modality:pack?.modality,issue:form.mode==='engine'?mediaPackIssue(pack):''};
}

export function dataIssue(form:Form) {
  const opts=albumOptions(form);
  if(opts.issue)return opts.issue;
  const chosen=rows(form.sheet.config.datasets);
  if (!chosen.length) return '请添加训练数据集';
  if (chosen.every(d=>d.isReg)) return '至少选择一份主数据';
  for(const d of chosen) {
    if (d.localPath) {
      if(form.mode==='engine'&&(opts.modality==='edit'||opts.modality==='video'))return '请将视频或配对素材登记为相册后选择';
      continue;
    }
    const album=form.catalog.albums.find(a=>a.id===d.id&&a.provider===form.sheet.settings.datasetProviderId);
    if(!album)return '源路径已失效 · '+value(d.id);
    const problem=albumProblem(album,opts);
    if(problem)return problem+' · '+album.name;
  }
  return '';
}

function AlbumTile({ album:a, chosen, form, toggle }:{album:Album;chosen:boolean;form:Form;toggle:()=>void}) {
  const problem=albumProblem(a,albumOptions(form));
  const counts=[
    a.missing?'缺标注 '+a.missing:'', a.corrupted?'损坏 '+a.corrupted:'', a.unpaired?'未配对 '+a.unpaired:'',
    a.small?'小图 '+a.small:'', a.transparent?'透明底 '+a.transparent:'',
  ].filter(Boolean);
  const label=problem||(counts.length?counts.join(' · '):a.review?'有待核对项':'相册可用');
  const summary=[a.images+' 张图片',a.videos?a.videos+' 段视频':'',a.resolution].filter(Boolean).join(' · ');
  const cover=a.cover&&form.host.apiBase+plug(a.provider)+'/datasets/'+encodeURIComponent(a.id)
    +'/thumb?size=256&key='+encodeURIComponent(a.cover);
  return <button type="button" className="relative text-left min-w-0 overflow-hidden rounded-2xl border transition-colors"
    aria-label={'选择 '+a.name} aria-pressed={chosen} data-testid={'dataset-card-'+a.id}
    disabled={form.disabled||!!problem&&!chosen} onClick={toggle}
    style={{background:'var(--stelaxis-surface-elevated)',borderColor:chosen?'var(--stelaxis-accent)':'var(--stelaxis-border)',
      boxShadow:chosen?'0 0 0 1px var(--stelaxis-accent)':undefined}}>
    <div className="relative grid place-items-center aspect-[16/9] overflow-hidden" style={{background:'var(--stelaxis-surface-hover)'}}>
      {cover?<img className="size-full object-cover" loading="lazy" alt={a.name} src={cover}/>:<Images size={30} style={muted}/>}
      <span className="grid absolute top-3 right-3 size-5 place-items-center rounded-full border" style={{
        background:chosen?'var(--stelaxis-primary-bg)':'var(--stelaxis-surface-elevated)',
        borderColor:chosen?'var(--stelaxis-accent)':'var(--stelaxis-border-strong)'}}>
        {chosen&&<Check size={14} style={{color:'var(--stelaxis-primary-fg)'}}/>}
      </span>
    </div>
    <div className="flex items-center gap-2 px-4 pt-3">
      <span className="font-semibold truncate flex-1" title={a.name}>{a.name}</span>
      <span title={label} aria-label={label}><StatusDot tone={a.broken?'error':a.review?'warning':'active'}/></span>
    </div>
    <div className="flex flex-wrap items-center gap-1 px-4 pt-1 pb-4 text-xs" style={muted}>
      <span>{problem||summary}</span>
      {!problem&&counts.length>0&&<span className="basis-full">{counts.join(' · ')}</span>}
    </div>
  </button>;
}

export function DatasetStep({form}:{form:Form}) {
  const {host,catalog,sheet:{config,settings},disabled}=form;
  const selectedMode=albumOptions(form).modality;
  const albumOnly=form.mode==='engine'&&(selectedMode==='video'||selectedMode==='edit');
  const [path, type]=useState('');
  const selected=rows(config.datasets);
  const [hint, explain]=useState('');
  const [albumHint, explainAlbum]=useState('');
  const [details,summarize]=useState<Record<string,Review>>({});
  const [lastScan,setLastScan]=useState<{path:string;info:Review}>();
  const [busy,wait]=useState(false);
  const task=useRef<AbortController|undefined>(undefined);
  useEffect(()=>()=>task.current?.abort(),[]);
  const scanLine=(info:Review)=><div className="text-xs flex gap-x-2 flex-wrap" style={muted}>
    {[[info.images,'图片'],[info.videos,'视频'],[info.pairs,'配对'],[info.unpaired,'未配对'],[info.missing,'缺标注'],
      [info.corrupted,'损坏'],[info.small,'小图'],[info.transparent,'透明底'],[info.symlinks,'异常链接']].map(([n,label])=>n===undefined?null:<span key={String(label)}>{label} {n}</span>)}
    {info.resolution&&<span>主分辨率 {info.resolution}</span>}
    {info.truncated&&<span>超出体检范围</span>}
  </div>;
  async function review(key:string,input:Data,add?:()=>void){
    task.current?.abort();
    const controller=new AbortController();
    task.current=controller;wait(true);explain('');
    if(add)setLastScan(undefined);
    try{
      const row=await host.fetchJson<Review>(studio+'/v3/dataset-review',{...post(input),signal:controller.signal});
      if(controller.signal.aborted)return;
      summarize(items=>({...items,[key]:row}));
      if(add){
        setLastScan({path:value(input.localDatasetPath)||row.name,info:row});
        if(row.symlinks||row.truncated)throw new Error(row.symlinks?'目录含 '+row.symlinks+' 个链接或非常规文件':'目录超出体检范围');
        if(form.mode!=='script'&&(row.videos||row.pairs||row.unpaired))throw new Error('目录含视频或配对素材');
        if(!(row.images||(form.mode==='script'&&row.videos))||row.corrupted)throw new Error(row.corrupted?'目录包含 '+row.corrupted+' 个损坏文件':'目录没有有效素材');
        add();
      }
    }catch(e){if(!controller.signal.aborted)explain(failure(e));}
    finally{if(!controller.signal.aborted)wait(false);}
  }
  const remove=(at:number)=>form.set('datasets',selected.filter((_,i)=>i!==at));
  const append=(entry:Data,provider=settings.datasetProviderId)=>{
    if(disabled)return;
    if(selected.some(row=>!!row.id)&&provider!==settings.datasetProviderId){
      explainAlbum('同一轮训练请选择同一数据集插件中的相册');return;
    }
    explain('');explainAlbum('');
    const {resolution:_resolution,...datasetDefaults}=form.defaults.dataset;
    form.change(s=>locked(s.config)?s:{...s,settings:{...s.settings,datasetProviderId:provider},
      config:{...s.config,datasets:[...rows(s.config.datasets),{...datasetDefaults,...entry}]}});
  };
  const local=(input=path)=>{
    const p=input.trim();
    if(!p||busy||disabled)return;
    const key=normalizedPath(p);
    if(selected.some(d=>normalizedPath(value(d.localPath))===key)){explain('该目录已在列表中');return;}
    void review(key,{localDatasetPath:p},()=>{append({localPath:p});type('');});
  };
  const manage=host.isPluginActive?.(datasetId);
  const browse=async()=>{
    try{ const dir=await host.pickDirectory('选择训练图片目录'); if(dir){type(dir);local(dir);} }
    catch(e){explain(failure(e));}
  };
  return <div className="space-y-6">
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-semibold text-base">选择相册</h2>
        {manage&&<Button variant="ghost" size="sm" onClick={()=>host.navigate('/p/'+datasetId)}><FolderPlus size={15}/>管理数据集</Button>}
      </div>
      {catalog.albumError&&<p style={muted}>{catalog.albumError}</p>}
      {albumHint&&<p role="alert" className="text-xs" style={{color:'var(--stelaxis-red)'}}>{albumHint}</p>}
      {catalog.albums.length?<div className="grid gap-4 [grid-template-columns:repeat(auto-fill,minmax(min(100%,206px),1fr))]">
        {catalog.albums.map(a=>{
          const i=selected.findIndex(d=>d.id===a.id&&a.provider===settings.datasetProviderId);
          return <AlbumTile key={a.provider+'/'+a.id} album={a} chosen={i>=0} form={form}
            toggle={()=>i>=0?remove(i):append({id:a.id},a.provider)}/>;
        })}
      </div>:<Card className="px-6 py-8 flex flex-wrap items-center justify-center gap-4">
        <span className="grid size-12 place-items-center rounded-2xl" style={{color:'var(--stelaxis-accent)',background:'var(--stelaxis-accent-soft)'}}><Images size={24}/></span>
        <div><p className="font-medium">{manage?'还没有相册':'数据集插件未启用'}</p>
          <p className="mt-1 text-xs" style={muted}>{manage?'可在数据集页新建相册，或直接添加本机目录。':'可直接使用本机图片目录。'}</p></div>
        {manage&&<Button onClick={()=>host.navigate('/p/'+datasetId)}>去数据集</Button>}
      </Card>}
    </section>
    {albumOnly?<p className="text-sm" style={muted}>
      请从已登记的相册中选择{selectedMode==='video'?'完整视频':'源图和目标图配对'}。外装适配器将读取素材与标注，请在启动页开启单步试跑。
    </p>:<section>
      <h2 className="mb-3 font-semibold">直接填写本机路径</h2>
      <Card className="p-4">
        <div className="flex flex-wrap gap-2">
          <div className="flex-1 min-w-[200px]"><Input aria-label="本机图片目录" placeholder="选择或输入图片目录"
            value={path} disabled={disabled} onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing)local();}}
            onChange={e=>{type(e.target.value);if(!e.target.value.trim())setLastScan(undefined);}}/></div>
          <Button disabled={disabled} onClick={()=>void browse()}><FolderOpen size={15}/>浏览</Button>
          <Button disabled={disabled||busy||!path.trim()} variant="primary" onClick={()=>local()}><Plus size={15}/>{busy?'速检中…':'添加'}</Button>
        </div>
        {lastScan&&<div className="mt-2 space-y-1">
          <div className="text-xs truncate" style={muted} title={lastScan.path}>速检摘要 · {lastScan.path}</div>
          {scanLine(lastScan.info)}
        </div>}
        {hint&&<p className="mt-2 text-xs" role="alert" style={{color:'var(--stelaxis-red)'}}>{hint}</p>}
      </Card>
    </section>}
    <section>
      <div className="flex gap-2 items-center mb-3"><h2 className="font-semibold">已选数据集</h2><Badge>{selected.length}</Badge></div>
      {selected.length?<Card>{selected.map((item,i)=>{
        const found=catalog.albums.find(a=>a.id===item.id&&a.provider===settings.datasetProviderId);
        const dir=value(item.localPath), key=dir?normalizedPath(dir):settings.datasetProviderId+'/'+value(item.id);
        const info=details[key];
        const name=found?.name||value(item.id)||dir;
        const missing=!!item.id&&!catalog.albums.some(a=>a.id===item.id&&a.provider===settings.datasetProviderId&&!a.broken);
        return <div key={i} className={'flex items-center gap-3 px-4 py-3 '+(i?'border-t':'')} style={edge}>
          <div className="flex-1 min-w-0">
            <div className="truncate" title={name}>{name}</div>
            {info&&scanLine(info)}
            {missing&&<span className="text-xs" style={{color:'var(--stelaxis-red)'}}>源路径已失效</span>}
          </div>
          <Button size="sm" variant="ghost" disabled={busy||missing} onClick={()=>void review(key,dir?{localDatasetPath:dir}:
            {datasetId:item.id,datasetProviderId:settings.datasetProviderId})}>体检</Button>
          <div className="w-28"><Select aria-label={'用途 · '+name} disabled={disabled} value={item.isReg?'reg':'main'}
            onChange={e=>form.set('datasets',selected.map((d,k)=>k===i?{...d,isReg:e.target.value==='reg'}:d))}>
            <option value="main">主数据</option><option value="reg">正则图</option></Select></div>
          <Button size="sm" variant="ghost" aria-label={'取消选择 '+name} disabled={disabled} onClick={()=>remove(i)}><X size={15}/></Button>
        </div>;
      })}</Card>:<p className="text-xs" style={muted}>尚未选择数据集</p>}
    </section>
  </div>;
}
