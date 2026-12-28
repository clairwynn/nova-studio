import React, { useState } from 'react';
import { Badge,Button,Card,Modal,Skeleton } from '@stelaxis/ui';
import type {DatasetMedia} from '@stelaxis/plugin-sdk';
import { errorText,type AlbumPort,type Details,type Duplicate } from './albumTypes.js';

type Props={port:AlbumPort;details:Details;rows:DatasetMedia[];groups:Duplicate[]|null;
  selected:Set<string>;toggle:(key:string)=>void;remove:()=>void;edit:(row:DatasetMedia)=>void};
export function CleanPane({port,details,rows,groups,selected,toggle,remove,edit}:Props){
  const [busy,setBusy]=useState(false),[white,setWhite]=useState(false);
  const transparent=rows.filter(i=>i.transparent).map(i=>i.filename);
  const summary=details.summary;
  const byName=new Map<string,DatasetMedia>();
  for(const item of rows){
    byName.set(item.filename,item);
    if(item.peer)byName.set(item.peer,item);
  }
  const values={
    素材:summary.total,主分辨率:summary.dominantResolution??'—',缺标注:summary.missing,空标注:summary.empty,
    读错只读:summary.readonly,损坏:summary.corrupted,小图:summary.small,透明底:summary.transparent,未配对:summary.unpaired,
    重复组:groups?.filter(g=>g.kind==='exact').length??'…',近似组:groups?.filter(g=>g.kind==='near').length??'…',
  };
  const apply=async(id?:string)=>{
    if(busy)return;
    setBusy(true);
    try{
      if(id){
        const r=await port.save<{count:number}>('/restore',id==='all'?{all:true}:{id});
        port.host.toast('success','已恢复 '+r.count+' 项');
      }else{
        const r=await port.save<{converted:number;skipped:number}>('/alpha-to-white',{files:transparent});
        port.host.toast('success','已转白底 '+r.converted+' 张','跳过 '+r.skipped+' 张，原图保存在 _原图');
      }
      setWhite(false);
      await port.refresh();
    }catch(e){port.host.toast('error','处理未完成',errorText(e));}finally{setBusy(false);}
  };
  return <div className="space-y-4">
    <Card className="p-4 space-y-4">
      <dl className="grid gap-x-4 gap-y-3" style={{gridTemplateColumns:'repeat(auto-fill,minmax(116px,1fr))'}}>
        {Object.entries(values).map(([name,value])=><div key={name}><dt className="text-xs opacity-75">{name}</dt>
          <dd className="text-base font-medium tabular-nums">{value}</dd></div>)}
      </dl>
      <div className="flex gap-2 items-center flex-wrap">
        <Button disabled={busy||!transparent.length} onClick={()=>setWhite(true)}>透明底转白底</Button>
        <Button disabled={busy||!selected.size} onClick={remove}>移入 _已移除（{selected.size}）</Button>
      </div>
    </Card>
    <details className="text-sm">
      <summary className="cursor-pointer">已移除 · {details.removed.reduce((n,r)=>n+r.titles.length,0)} 项</summary>
      <div className="space-y-2 mt-3">
        {!!details.removed.length&&<Button size="sm" disabled={busy} onClick={()=>void apply('all')}>全部恢复</Button>}
        {details.removed.map(row=><Card key={row.id} className="flex items-center gap-4 justify-between p-3">
          <div className="min-w-0"><p className="truncate" title={row.titles.join('、')}>{row.titles.join('、')}</p>
            <p className="text-xs opacity-70">{new Date(row.created).toLocaleString()}</p></div>
          <Button size="sm" disabled={busy} onClick={()=>void apply(row.id)}>恢复 {row.titles.length} 项</Button>
        </Card>)}
      </div>
    </details>
    {rows.some(i=>i.unpaired||i.corrupted||!i.captionEditable)&&<details className="text-sm">
      <summary className="cursor-pointer">需检查的素材</summary>
      {rows.filter(i=>i.unpaired||i.corrupted||!i.captionEditable).map(i=>
        <label className="flex gap-2 mt-2" key={i.filename}>
          <input type="checkbox" checked={selected.has(i.filename)} onChange={()=>toggle(i.filename)}/>
          <Badge tone="warning">{i.corrupted?'损坏':i.unpaired?'未配对':'标注只读'}</Badge>
          <button className="truncate" onClick={()=>edit(i)}>{i.filename}</button></label>)}
    </details>}
    {!groups?<Skeleton label="正在比较图片"/>:!groups.length?<p className="text-xs">未发现重复或近似图。</p>:
      groups.map(group=><Card key={group.id} className="p-4 space-y-3">
        <h3 className="text-sm">{group.kind==='near'?'近似图片':'相同图片'} · {group.files.length} 张</h3>
        <div className="flex flex-wrap gap-3">
          {group.files.map(n=>{
            const item=byName.get(n);
            if(!item)return null;
            return <div className="text-xs w-36" key={n}>
              <button onClick={()=>edit(item)} title={n}><img loading="lazy" className="w-36 h-36 rounded-lg object-contain" src={port.media(n)} alt={n}/></button>
              <label className="flex items-center gap-1"><input type="checkbox" checked={selected.has(item.filename)}
                onChange={()=>toggle(item.filename)}/><span className="truncate" title={n}>{n}</span></label>
              {item.kind==='pair'&&<Badge>移除将含整对</Badge>}
              {n===group.keepSuggestion&&<Badge tone="success">建议保留</Badge>}
            </div>;
          })}
        </div>
      </Card>)}
    <Modal open={white} title="转换透明底图片" onClose={()=>setWhite(false)} closeDisabled={busy} dangerous>
      <p className="mb-4 text-sm">共 {transparent.length} 项。先校验 _原图 中的无损备份，再替换对应素材。联接相册会同步修改源文件。</p>
      <div className="flex justify-end gap-2"><Button data-stelaxis-cancel disabled={busy} onClick={()=>setWhite(false)}>取消</Button>
        <Button variant="primary" disabled={busy} onClick={()=>void apply()}>备份并转换</Button></div>
    </Modal>
  </div>;
}
