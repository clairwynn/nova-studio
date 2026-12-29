import React,{useEffect,useState} from 'react';
import { cachedJpegThumbnail,hasJpegThumbnail,loadJpegThumbnail } from './jpegThumbnail.js';

export function Thumbnail({src,name,className='min-w-0 flex-1 h-full object-cover'}:{
  src:string;name:string;className?:string;
}){
  const [invalid,setInvalid]=useState('');
  const [local,setLocal]=useState<{source:string;url:string}>(),[unavailable,setUnavailable]=useState('');
  const source=/\.jpe?g$/i.test(name)?src.replace(/\/thumb\?/,'/thumb-source?'):'';
  useEffect(()=>{
    if(!source||source===src)return;
    const cached=cachedJpegThumbnail(source);
    if(!cached&&invalid!==src)return;
    const controller=new AbortController();
    let url='';
    void (cached?Promise.resolve(cached):loadJpegThumbnail(source,controller.signal)).then(blob=>{
      if(controller.signal.aborted)return;
      url=URL.createObjectURL(blob);
      setLocal({source:src,url});
    }).catch(()=>{if(!controller.signal.aborted)setUnavailable(src);});
    return ()=>{controller.abort();if(url)URL.revokeObjectURL(url);};
  },[source,src,invalid]);
  if(local?.source===src)return <img className={className} alt={name} src={local.url}/>;
  if(unavailable===src||invalid===src&&(!source||source===src))
    return <span className="text-xs opacity-70">无缩略图</span>;
  if(invalid===src||source&&hasJpegThumbnail(source))return <span className="text-xs opacity-70" role="status">正在缩放</span>;
  return <img loading="lazy" decoding="async" className={className} alt={name} src={src} onError={()=>setInvalid(src)}/>;
}
