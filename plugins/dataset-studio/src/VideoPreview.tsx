import React, { useEffect, useRef, useState } from 'react';
import type { DatasetMedia } from '@stelaxis/plugin-sdk';
import { Button, Input } from '@stelaxis/ui';
import { type AlbumPort, errorText } from './albumTypes.js';

export function VideoPreview({item,port}:{item:DatasetMedia;port:AlbumPort}){
  const ref=useRef<HTMLVideoElement>(null);
  const [start,setStart]=useState(item.range?.start??0),[end,setEnd]=useState(item.range?.end??item.duration??0);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const [frames,setFrames]=useState<{at:number;url:string}[]>([]);
  const src=port.media(item.filename);
  useEffect(()=>{
    const video=document.createElement('video'),canvas=document.createElement('canvas');
    video.muted=true;video.preload='auto';video.crossOrigin='anonymous';canvas.width=136;canvas.height=86;
    let i=0,stopped=false;
    const done=()=>{stopped=true;video.onseeked=null;video.onloadedmetadata=null;video.onerror=null;video.removeAttribute('src');video.load();};
    const seek=()=>{
      if(i>=6||!Number.isFinite(video.duration)||!video.duration){done();return;}
      video.currentTime=video.duration*(i+0.5)/6;
    };
    video.onloadedmetadata=seek;
    video.onseeked=()=>{
      if(stopped)return;
      try{
        const scale=Math.min(canvas.width/video.videoWidth,canvas.height/video.videoHeight);
        const w=video.videoWidth*scale,h=video.videoHeight*scale;
        canvas.getContext('2d')?.drawImage(video,(canvas.width-w)/2,(canvas.height-h)/2,w,h);
        const row={at:video.currentTime,url:canvas.toDataURL('image/jpeg',0.75)};
        setFrames(prev=>[...prev,row]);
        i++;seek();
      }catch{done();setError('当前视频编码无法生成缩略图');}
    };
    video.onerror=()=>{if(!stopped){setError('本机无法预览该视频编码');done();}};
    setFrames([]);video.src=src;
    return done;
  },[src]);
  const save=async()=>{
    setBusy(true);setError('');
    try{
      await port.save('/clip',{filename:item.filename,start,end},'PUT');
      port.host.toast('success','片段已标记，保留完整视频');
      await port.refresh();
    }catch(e){setError(errorText(e));}finally{setBusy(false);}
  };
  return <div className="space-y-2 text-xs">
    <video ref={ref} controls preload="metadata" className="rounded-xl w-full max-h-56" src={src}/>
    <div className="grid gap-1" style={{gridTemplateColumns:"repeat(6, minmax(0, 1fr))"}}>
      {frames.map(v=><button type="button" key={v.at} className="min-w-0 rounded-md tabular-nums text-[11px] overflow-hidden" onClick={()=>{if(ref.current)ref.current.currentTime=v.at;}}>
        <img className="w-full rounded mb-1" src={v.url} alt={v.at.toFixed(1)+' 秒'}/>{v.at.toFixed(1)}s</button>)}
    </div>
    <div className="grid grid-cols-2 gap-2">
      <label>起点（秒）<Input type="number" step="0.1" min="0" value={start} onChange={e=>setStart(prev=>Number.isFinite(e.target.valueAsNumber)?e.target.valueAsNumber:prev)}/></label>
      <label>终点（秒）<Input type="number" step="0.1" min="0" value={end} onChange={e=>setEnd(prev=>Number.isFinite(e.target.valueAsNumber)?e.target.valueAsNumber:prev)}/></label>
      <Button size="sm" onClick={()=>setStart(ref.current?.currentTime??0)}>设为起点</Button>
      <Button size="sm" onClick={()=>setEnd(ref.current?.currentTime??0)}>设为终点</Button>
    </div>
    <Button size="sm" disabled={!!port.references.length||busy||start<0||end<=start||end>(item.duration??0)} onClick={()=>void save()}>保存片段标记</Button>
    {error&&<p role="alert">{error}</p>}
  </div>;
}
