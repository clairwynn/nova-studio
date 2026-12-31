import React, { useState } from 'react';
import { Button,Card,Modal,Skeleton } from '@stelaxis/ui';
import { VirtualTiles } from './VirtualTiles.js';
import { errorText,type AlbumPort,type Details,type Duplicate,type MediaRow } from './albumTypes.js';

type Props={port:AlbumPort;details:Details;rows:MediaRow[];groups:Duplicate[]|null;
  busy:boolean;setBusy:(value:boolean)=>void;white:boolean;setWhite:(value:boolean)=>void;
  selected:Set<string>;toggle:(key:string)=>void;remove:()=>void;edit:(row:MediaRow)=>void};
export function CleanPane({port,details,rows,groups,selected,toggle,remove,edit,busy,setBusy,white,setWhite}:Props){
  const transparent=rows.filter(i=>i.transparent).map(i=>i.filename);
  const summary=details.summary,locked=Boolean(port.references.length);
  const [conflicts,setConflicts]=useState<{id:string;reason:string}[]>([]);
  const byName=new Map(rows.map(item=>[item.filename,item]));
  const groupLabel=new Map<string,string>();
  const duplicates:MediaRow[]=[];
  for(const [index,group] of (groups??[]).entries())for(const file of group.files){
    const item=byName.get(file);
    if(!item)continue;
    groupLabel.set(file,(group.kind==='near'?'近似':'相同')+' · 第 '+(index+1)+' 组');
    duplicates.push(item);
  }
  const issues=rows.filter(i=>i.unpaired||i.corrupted||!i.captionEditable||i.rangeError);
  const values={
    素材:summary.total,主分辨率:summary.dominantResolution??'—',缺标注:summary.missing,空标注:summary.empty,
    读错只读:summary.readonly,损坏:summary.corrupted,小图:summary.small,透明底:summary.transparent,未配对:summary.unpaired,
    重复组:groups?.filter(g=>g.kind==='exact').length??'…',近似组:groups?.filter(g=>g.kind==='near').length??'…',
  };
  const apply=async(id?:string)=>{
    if(busy||locked)return;
    setConflicts([]);
    setBusy(true);
    try{
      if(id){
        const r=await port.save<{count:number;conflicts?:{id:string;reason:string}[]}>('/restore',id==='all'?{all:true}:{id});
        setConflicts(r.conflicts??[]);
        if(r.count)port.host.toast('success','已恢复 '+r.count+' 项');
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
    </Card>
    <div className="sticky top-0 z-10 flex gap-2 items-center flex-wrap p-2 rounded-lg"
      style={{background:'var(--stelaxis-surface-elevated)'}}>
      <Button disabled={locked||busy||!transparent.length||rows.length<summary.total} onClick={()=>setWhite(true)}>透明底转白底</Button>
      <Button disabled={locked||busy||!selected.size} onClick={remove}>移除（{selected.size}）</Button>
    </div>
    {!!conflicts.length&&<ul role="status" className="space-y-1 text-xs">
      {conflicts.map(x=><li key={x.id}>{details.removed.find(row=>row.id===x.id)?.titles.join('、')??x.id} · {x.reason}</li>)}
    </ul>}
    <details className="text-sm">
      <summary className="cursor-pointer">已移除 · {details.removed.reduce((n,r)=>n+r.titles.length,0)} 项</summary>
      <div className="space-y-2 mt-3">
        {!!details.removed.length&&<Button size="sm" disabled={busy||locked} onClick={()=>void apply('all')}>全部恢复</Button>}
        {details.removed.map(row=><Card key={row.id} className="flex items-center gap-4 justify-between p-3">
          <div className="min-w-0"><p className="truncate" title={row.titles.join('、')}>{row.titles.join('、')}</p>
            <p className="text-xs opacity-70">{new Date(row.created).toLocaleString()}</p></div>
          <Button size="sm" disabled={busy||locked} onClick={()=>void apply(row.id)}>恢复 {row.titles.length} 项</Button>
        </Card>)}
      </div>
    </details>
    {!!issues.length&&<details className="text-sm">
      <summary className="cursor-pointer">需检查的素材 · {issues.length} 项</summary>
      <VirtualTiles rows={issues} selected={selected} thumb={port.thumb} toggle={toggle} onEdit={edit}/>
    </details>}
    {!groups?<Skeleton label="正在比较素材"/>:!groups.length?<p className="text-xs">未发现重复或近似素材。</p>:
      <VirtualTiles rows={duplicates} selected={selected} thumb={port.thumb} toggle={toggle} onEdit={edit}
        annotation={row=>groupLabel.get(row.filename)}/>}
    <Modal open={white} title="转换透明底图片" onClose={()=>setWhite(false)} closeDisabled={busy} dangerous>
      <p className="mb-4 text-sm">共 {transparent.length} 项。先校验 _原图 中的无损备份，再替换对应素材。联接相册会同步修改源文件。</p>
      <div className="flex justify-end gap-2"><Button data-stelaxis-cancel disabled={busy} onClick={()=>setWhite(false)}>取消</Button>
        <Button variant="primary" disabled={busy||locked} onClick={()=>void apply()}>备份并转换</Button></div>
    </Modal>
  </div>;
}
