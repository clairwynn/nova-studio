import React,{useEffect,useLayoutEffect,useRef,useState} from 'react';
import {Badge,Button,Input,InspectorDrawer,Modal,SegmentedControl,Textarea} from '@stelaxis/ui';
import type {DictionaryEntry} from '@stelaxis/plugin-sdk';
import {type AlbumPort,type MediaRow,errorText} from './albumTypes.js';
import {VideoPreview} from './VideoPreview.js';
import {Rewrite} from './Rewrite.js';
import {bindCaptionKeys} from './captionKeys.js';

export function splitCaption(text:string,natural:boolean){
  return text.split(natural?/(?<=[。！？!?])\s*|(?<=\.)\s+|\r?\n/u:/[,，\n]/)
    .map(w=>w.trim()).filter(Boolean);
}

// Apply dictionary results to the latest text, including edits made while the
// request was pending. Do not rewrite existing punctuation or repeated tags.
export function appendCaptionTag(tag:string){
  return (current:string)=>{
    if(splitCaption(current,false).includes(tag))return current;
    const separator=!current.trim()||/[,，\n]\s*$/.test(current)?'':', ';
    return current+separator+tag;
  };
}

function AddTag({port,add,disabled,adding,setAdding}:{
  port:AlbumPort;add:(word:string)=>void;disabled:boolean;adding:boolean;setAdding:(value:boolean)=>void;
}){
  const [word,setWord]=useState(''),[options,setOptions]=useState<DictionaryEntry[]>([]);
  const collector=port.tools.collector;
  const resolving=useRef<AbortController|null>(null);
  useLayoutEffect(()=>()=>{
    if(resolving.current){
      resolving.current.abort();
      resolving.current=null;
      setAdding(false);
    }
  },[collector,port.host,setAdding]);
  useEffect(()=>{
    setOptions([]);
    if(!collector||!word.trim())return;
    const ac=new AbortController();
    const t=setTimeout(()=>{
      const url='/api/plugins/'+collector+'/dictionary?limit=8&q='+encodeURIComponent(word.trim());
      void port.host.fetchJson<{entries:DictionaryEntry[]}>(url,{signal:ac.signal})
        .then(r=>{if(!ac.signal.aborted)setOptions(r.entries);}).catch(()=>{});
    },120);
    return ()=>{ac.abort();clearTimeout(t);};
  },[word,collector,port.host]);
  const insert=async(raw:string)=>{
    const normalize=(input:string)=>input.trim().normalize('NFKC').toLowerCase().replace(/\s+/g,'_');
    const key=normalize(raw);
    if(!key||disabled||resolving.current)return;
    const exact=(entries:DictionaryEntry[])=>entries.find(o=>[o.zh,o.tag,...o.aliases].some(label=>normalize(label)===key));
    let result=exact(options);
    if(collector&&!result){
      const ac=new AbortController();
      resolving.current=ac;setAdding(true);
      try{
        const url='/api/plugins/'+collector+'/dictionary?limit=8&q='+encodeURIComponent(key);
        const signal=AbortSignal.any([ac.signal,AbortSignal.timeout(5000)]);
        result=exact((await port.host.fetchJson<{entries:DictionaryEntry[]}>(url,{signal})).entries);
      }catch{/* An unavailable dictionary still allows adding the literal tag. */}
      finally{
        if(resolving.current===ac){resolving.current=null;setAdding(false);}
      }
      if(ac.signal.aborted)return;
    }
    add(result?.tag??raw.trim());setWord(value=>value===raw?'':value);
  };
  return <div className="space-y-2">
    <div className="flex items-center gap-2">
      <Input value={word} disabled={disabled&&!adding} aria-label="查找或添加标签" placeholder={collector?'搜中文、英文或别名':'输入新标签'} onChange={e=>setWord(e.target.value)}
        onKeyDown={e=>{if(e.key==='Enter'&&!e.repeat&&!e.nativeEvent.isComposing&&e.nativeEvent.keyCode!==229){e.preventDefault();void insert(word);}}}/>
      <Button disabled={disabled||!word.trim()} onClick={()=>void insert(word)}>{adding?'添加中…':'添加'}</Button>
    </div>
    {collector&&!!options.length&&<div className="flex gap-1 flex-wrap">{options.map(o=>
      <Button key={o.tag} size="sm" disabled={disabled} onClick={()=>{add(o.tag);setWord('');}}>{o.zh} · {o.tag}</Button>)}</div>}
  </div>;
}

export function CaptionEditor({item,port,close,move,first,last}:{
  item:MediaRow;port:AlbumPort;close:()=>void;move:(step:number)=>void;first:boolean;last:boolean;
}){
  const [text,setText]=useState(item.caption),[natural,setNatural]=useState(/[。！？]|\.\s/.test(item.caption));
  const [selected,setSelected]=useState(-1),[edit,setEdit]=useState(''),[busy,setBusy]=useState(false);
  const [prompt,setPrompt]=useState<number|null>(null),[error,setError]=useState('');
  const drag=useRef(-1),content=useRef<HTMLDivElement>(null),saving=useRef(false);
  const [adding,setAdding]=useState(false);
  const pending=busy||adding;
  const parts=splitCaption(text,natural);
  const locked=Boolean(port.references.length);
  const dirty=text!==item.caption||selected>=0&&edit!==parts[selected];
  const join=(rows:string[])=>rows.join(natural?' ':', ');
  const reset=()=>{setSelected(-1);setEdit('');};
  const update=(rows:string[])=>{setText(join(rows));reset();};
  const change=(i:number,v:string)=>{const all=[...parts];all[i]=v.trim();update(all.filter(Boolean));};
  const leave=(n=0)=>{if(n)move(n);else close();};
  const go=(step=0)=>{if(!pending){if(dirty)setPrompt(step);else leave(step);}};
  const save=async()=>{
    if(!item.captionEditable||locked||pending||saving.current||!dirty)return;
    const caption=selected>=0?join(parts.map((v,i)=>i===selected?edit.trim():v).filter(Boolean)):text;
    saving.current=true;setBusy(true);setError('');
    try{
      await port.saveCaption(item,caption);
      close();
      port.host.toast('success','标注已保存',item.filename);
    }catch(e){setError(errorText(e));}finally{saving.current=false;setBusy(false);}
  };
  useEffect(()=>{
    if(prompt!==null)return;
    return bindCaptionKeys(window,{content:content.current,save:()=>void save(),
      previous:first?undefined:()=>go(-1),next:last?undefined:()=>go(1)});
  });
  return <InspectorDrawer open wide={item.kind==='pair'} title="标注编辑" subtitle={item.kind==='pair'?'左为原图，右为目标图':undefined} onClose={()=>go()}>
    <div ref={content} data-stelaxis-unsaved={dirty||pending} className="space-y-4 text-sm">
      <div className="flex items-center gap-1">
        <Button size="sm" onClick={()=>go(-1)} disabled={first||pending}>上一项</Button>
        <span className="flex-1 text-center truncate" title={item.filename}>{item.filename}</span>
        <Button size="sm" onClick={()=>go(1)} disabled={last||pending}>下一项</Button>
      </div>
      {item.corrupted?<Badge tone="danger">素材无法读取</Badge>:item.kind==='video'?<VideoPreview item={item} port={port}/>:
        <div className="flex gap-1 rounded-xl overflow-hidden" style={{background:'var(--stelaxis-surface)'}}>
          {[item.filename,item.peer].filter((name):name is string=>!!name).map(name=>
            <img key={name} className="flex-1 min-w-0 max-h-64 object-contain" alt={name} src={port.media(name)}/>)}
        </div>}
      {item.width&&<p className="text-xs opacity-70">{item.width} × {item.height} {item.duration&&' · '+item.duration.toFixed(1)+' 秒'}</p>}
      {item.rangeError&&<p role="status">{item.rangeError}</p>}
      {!item.captionEditable?<p role="alert">{item.captionError??'标注无法读取，已锁定只读。'}
        {item.captionErrorCode&&<code className="ml-2">{item.captionErrorCode}</code>}</p>:<>
        <fieldset disabled={pending}><SegmentedControl value={natural?'natural':'tags'} options={[{value:'tags',label:'标签'},{value:'natural',label:'自然语言'}]}
          onChange={v=>{if(selected>=0)change(selected,edit);setNatural(v==='natural');}}/></fieldset>
        <Textarea aria-label="标注全文" value={text} rows={4} disabled={busy||selected>=0} onChange={e=>setText(e.target.value)}/>
        <div className={natural?'space-y-2':'flex flex-wrap gap-1.5'}>
          {parts.map((v,i)=><div className={'flex items-center gap-1 max-w-full '+(natural?'rounded-xl p-2':'rounded-full px-2 py-1')}
            style={{background:'var(--stelaxis-accent-soft)',color:'var(--stelaxis-accent)'}} key={i}
            draggable={selected<0&&!pending} onDragStart={e=>{drag.current=i;e.dataTransfer.setData('text/plain',v);}}
            onDragEnd={()=>{drag.current=-1;}} onDragOver={e=>e.preventDefault()} onDrop={e=>{
              e.preventDefault();
              if(drag.current<0||pending)return;
              const all=[...parts];all.splice(i,0,...all.splice(drag.current,1));drag.current=-1;update(all);
            }}>
            <button className="min-w-0 break-words text-left text-xs" disabled={pending||selected>=0}
              onKeyDown={e=>{
                if(!e.altKey||!['ArrowUp','ArrowDown'].includes(e.key))return;
                const target=i+(e.key==='ArrowUp'?-1:1);
                if(target<0||target>=parts.length)return;
                e.preventDefault();e.stopPropagation();
                const all=[...parts];all.splice(target,0,...all.splice(i,1));update(all);
              }}
              onClick={()=>{setSelected(i);setEdit(v);}}>{v}</button>
            <button className="ml-auto text-xs" disabled={pending||selected>=0} aria-label={'删除 '+v}
              onClick={()=>update(parts.filter((_,k)=>i!==k))}>×</button>
          </div>)}
        </div>
        {selected>=0?<div className="space-y-2">
          <Textarea aria-label="修改片段" value={edit} disabled={busy} onChange={e=>setEdit(e.target.value)}/>
          <Button disabled={busy} onClick={()=>change(selected,edit)}>应用</Button> <Button onClick={reset} disabled={busy}>取消编辑</Button>
        </div>:natural?port.tools.tagger&&<Rewrite id={port.tools.tagger} host={port.host} text={text} apply={setText}/>:
          <AddTag port={port} disabled={pending} adding={adding} setAdding={setAdding} add={v=>setText(appendCaptionTag(v))}/>}
        {error&&<p role="alert">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button onClick={()=>go()} disabled={pending}>关闭</Button>
          <Button variant="primary" disabled={pending||locked||!dirty} onClick={()=>void save()}>保存标注</Button>
        </div>
      </>}
    </div>
    <Modal open={prompt!==null} dangerous title="放弃未保存的标注？" onClose={()=>setPrompt(null)}>
      <div className="flex gap-2 justify-end">
        <Button data-stelaxis-cancel onClick={()=>setPrompt(null)}>取消</Button>
        <Button variant="danger" onClick={()=>leave(prompt??0)}>放弃更改</Button>
      </div>
    </Modal>
  </InspectorDrawer>;
}
