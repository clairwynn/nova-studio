import React, { useState } from 'react';
import { Check, FolderOpen, FolderPlus, Images, Plus, X } from 'lucide-react';
import { Badge, Button, Card, Input, Select, StatusDot } from '@stelaxis/ui';
import { datasetId, failure, plug, rows, value, type Album, type Data, type Form } from './state.js';

const muted = { color:'var(--stelaxis-text-secondary)' };
const edge = { borderColor:'var(--stelaxis-border)' };

export function dataIssue(form:Form) {
  const chosen=rows(form.sheet.config.datasets);
  if (!chosen.length) return '请添加训练数据集';
  if (chosen.every(d=>d.isReg)) return '至少选择一份主数据';
  for(const d of chosen) {
    if (d.localPath) continue;
    const album=form.catalog.albums.find(a=>a.id===d.id&&a.provider===form.sheet.settings.datasetProviderId);
    if (!album||album.broken) return '源路径已失效 · '+value(d.id);
    if (!album.images) return '相册没有有效图片 · '+album.name;
    if (album.paired) return '相册含配对素材 · '+album.name;
    if (album.videos) return '相册含视频 · '+album.name;
  }
  return '';
}

function AlbumTile({ album:a, chosen, form, toggle }:{album:Album;chosen:boolean;form:Form;toggle:()=>void}) {
  const label=a.broken?'源路径已失效':a.review?'有待核对项':'相册可用';
  const summary=[a.images+' 张图片',a.videos?a.videos+' 段视频':'',a.resolution].filter(Boolean).join(' · ');
  const cover=a.provider===datasetId&&a.cover&&form.host.apiBase+plug(a.provider)+'/datasets/'+encodeURIComponent(a.id)
    +'/media?file='+encodeURIComponent(a.cover);
  return <button type="button" className="relative text-left min-w-0 overflow-hidden rounded-2xl border transition-colors"
    aria-label={'选择 '+a.name} aria-pressed={chosen} data-testid={'dataset-card-'+a.id}
    disabled={form.disabled||a.broken&&!chosen} onClick={toggle}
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
      {a.broken?'源路径已失效':summary}
    </div>
  </button>;
}

export function DatasetStep({form}:{form:Form}) {
  const {host,catalog,sheet:{config,settings},disabled}=form;
  const [path, type]=useState('');
  const selected=rows(config.datasets);
  const [hint, explain]=useState('');
  const remove=(at:number)=>form.set('datasets',selected.filter((_,i)=>i!==at));
  const append=(entry:Data,provider=settings.datasetProviderId)=>{
    if(disabled)return;
    if(selected.some(row=>!!row.id)&&provider!==settings.datasetProviderId){
      explain('同一轮训练请选择同一数据集插件中的相册');return;
    }
    explain('');
    form.change(s=>({...s,settings:{...s.settings,datasetProviderId:provider},
      config:{...s.config,datasets:[...rows(s.config.datasets),{...form.defaults.dataset,...entry}]}}));
  };
  const local=()=>{
    const p=path.trim();
    if(!p)return;
    if(selected.some(d=>value(d.localPath).toLowerCase()===p.toLowerCase())){explain('该目录已在列表中');return;}
    append({localPath:p});type('');
  };
  const manage=host.isPluginActive?.(datasetId);
  const browse=async()=>{
    try{ const dir=await host.pickDirectory('选择训练图片目录'); if(dir)type(dir); }
    catch(e){explain(failure(e));}
  };
  return <div className="space-y-6">
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-semibold text-base">选择相册</h2>
        {manage&&<Button variant="ghost" size="sm" onClick={()=>host.navigate('/p/'+datasetId)}><FolderPlus size={15}/>管理数据集</Button>}
      </div>
      {catalog.albumError&&<p style={muted}>{catalog.albumError}</p>}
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
    <section>
      <h2 className="mb-3 font-semibold">直接填写本机路径</h2>
      <Card className="p-4">
        <div className="flex flex-wrap gap-2">
          <div className="flex-1 min-w-[200px]"><Input aria-label="本机图片目录" placeholder="选择或输入图片目录"
            value={path} disabled={disabled} onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing)local();}} onChange={e=>type(e.target.value)}/></div>
          <Button disabled={disabled} onClick={()=>void browse()}><FolderOpen size={15}/>浏览</Button>
          <Button disabled={disabled||!path.trim()} variant="primary" onClick={local}><Plus size={15}/>添加</Button>
        </div>
        {hint&&<p className="mt-2" role="alert">{hint}</p>}
      </Card>
    </section>
    <section>
      <div className="flex gap-2 items-center mb-3"><h2 className="font-semibold">已选数据集</h2><Badge>{selected.length}</Badge></div>
      {selected.length?<Card>{selected.map((item,i)=>{
        const name=value(item.id)||value(item.localPath);
        const missing=!!item.id&&!catalog.albums.some(a=>a.id===item.id&&a.provider===settings.datasetProviderId&&!a.broken);
        return <div key={i} className={'flex items-center gap-3 px-4 py-3 '+(i?'border-t':'')} style={edge}>
          <div className="flex-1 min-w-0">
            <div className="truncate" title={name}>{name}</div>
            {missing&&<span className="text-xs" style={{color:'var(--stelaxis-red)'}}>源路径已失效</span>}
          </div>
          <div className="w-28"><Select aria-label={'用途 · '+name} disabled={disabled} value={item.isReg?'reg':'main'}
            onChange={e=>form.set('datasets',selected.map((d,k)=>k===i?{...d,isReg:e.target.value==='reg'}:d))}>
            <option value="main">主数据</option><option value="reg">正则图</option></Select></div>
          <Button size="sm" variant="ghost" aria-label={'取消选择 '+name} disabled={disabled} onClick={()=>remove(i)}><X size={15}/></Button>
        </div>;
      })}</Card>:<p className="text-xs" style={muted}>尚未选择数据集</p>}
    </section>
  </div>;
}
