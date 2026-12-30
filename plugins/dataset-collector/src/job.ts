import { createHash, randomUUID } from 'node:crypto';
import type { DatasetMedia, PluginContext } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import { canonicalTags, Filter, network, Throttled, type Query } from './danbooru.js';
import { createDictionary, dictionaryInput } from './dictionary.js';

export interface Collection {
  jobId:string; album:string; done:number; total:number; duplicates:number;
  stage:'running'|'completed'|'failed'|'cancelled'; errors:string[];
}
const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const describe=(err:unknown)=>err instanceof Error&&!('errno'in err)?err.message.slice(0,180):'读写失败';

const countSchema=z.record(z.number().int().nonnegative().safe());
export function collector(ctx:PluginContext,source=network()){
  const savedRows=dictionaryInput.safeParse(ctx.settings?.get('dictionaryRows',[]));
  let overrides=savedRows.success?savedRows.data:[];
  let dictionary=createDictionary(overrides);
  const savedCounts=countSchema.safeParse(ctx.settings?.get('dictionaryCounts',{}));
  const history=new Map<string,Collection>(),counts=new Map<string,number>(savedCounts.success?Object.entries(savedCounts.data):[]);
  let active:{task:Collection;controller:AbortController;settled:Promise<void>}|undefined,closed=false;
  const progress=(p:Collection)=>ctx.events.emit({type:'dataset.collector.progress',
    jobId:p.jobId,total:p.total,done:p.done,stage:p.stage,failed:p.errors.length});
  async function run(query:Query,task:Collection,signal:AbortSignal){
    const id=query.targetDatasetDir;
    let finish:(()=>void)|undefined;
    try{
      const album=ctx.registry.getDatasetProvider();
      if(!album?.collectMedia||!album.listMedia||!album.readMedia||!(await album.getDataset(id)))
        throw new Error('数据集已失效或插件未启用');
      if('beginDatasetWrites'in album&&typeof album.beginDatasetWrites==='function')
        finish=album.beginDatasetWrites(signal) as ()=>void;
      const refs=await ctx.registry.listResourceRefs?.('dataset',id);
      if(!refs||refs.length)throw new Error('无法确认写入权限或数据集正在训练');
      const existing=await album.listMedia(id),known=new Set(existing.map(i=>i.filename.toLowerCase().replace(/\.[^.]+$/,'')));
      const hashes=new Set<string>(),seen=new Set<number>();
      const sizes=new Map<number,DatasetMedia[]>();
      for(const item of existing)if(item.kind==='image'&&!item.corrupted){
        const list=sizes.get(item.size)??[];
        list.push(item);sizes.set(item.size,list);
      }
      progress(task);
      let next=true;
      for(let page=1;next&&page<=25&&task.done<task.total;page++){
        signal.throwIfAborted();
        const {entries,more}=await source.page(query,page,signal,dictionary.canonical);
        next=more;
        for(const item of entries){
          signal.throwIfAborted();
          if(task.done>=task.total)break;
          const stem='danbooru_'+item.id;
          if(seen.has(item.id)||known.has(stem)){task.duplicates++;continue;}
          seen.add(item.id);
          let phase:'远端下载'|'本机校验'|'本机写入'='远端下载',localFile='';
          try{
            const bytes=await source.image(item,signal);
            const sha=digest(bytes);
            phase='本机校验';
            const candidates=sizes.get(bytes.length)??[];
            while(candidates.length){
              const candidate=candidates.shift()!;
              localFile=candidate.filename;
              signal.throwIfAborted();
              hashes.add(digest((await album.readMedia(id,candidate.filename,candidate.revision)).bytes));
            }
            sizes.delete(bytes.length);
            localFile='';
            if(hashes.has(sha)){task.duplicates++;continue;}
            if(ctx.registry.getDatasetProvider()!==album)throw new Error('数据集插件已更换');
            const tags=[...new Set(item.tag_string.trim().split(/\s+/).filter(Boolean))];
            if(!tags.length)throw new Error('缺少原始标签');
            signal.throwIfAborted();
            phase='本机写入';
            await album.collectMedia(id,stem+'.'+item.file_ext,bytes,tags.join(', '),signal,
              {width:item.image_width,height:item.image_height});
            hashes.add(sha);
            for(const word of tags)counts.set(word,(counts.get(word)??0)+1);
            task.done++;
          }catch(e){
            signal.throwIfAborted();
            if(e instanceof Throttled||ctx.registry.getDatasetProvider()!==album)throw e;
            task.errors.push(phase+' · '+(localFile||'#'+item.id)+' · '+describe(e));
            if(task.errors.length>=25)throw new Error('失败条目过多，已暂停');
          }
          progress(task);
        }
      }
      task.stage=signal.aborted?'cancelled':'completed';
    }catch(err){
      task.stage=signal.aborted?'cancelled':'failed';
      if(!signal.aborted)task.errors.push(describe(err));
    }finally{
      finish?.();
      try{
        if(task.done)ctx.settings?.set('dictionaryCounts',Object.fromEntries(counts));
      }catch{
        task.errors.push('标签统计保存失败');
      }
      active=undefined;
      progress(task);
    }
  }
  async function start(input:unknown){
    const query=Filter.parse(input);
    canonicalTags(query,dictionary.canonical);
    if(active||closed)throw new Error('已有采集任务或插件已停用');
    const task:Collection={jobId:randomUUID(),album:query.targetDatasetDir,done:0,total:query.maxCount,
      duplicates:0,errors:[],stage:'running'};
    const controller=new AbortController();
    while(history.size>=15)history.delete(history.keys().next().value!);
    history.set(task.jobId,task);
    active={controller,task,settled:Promise.resolve().then(()=>run(query,task,controller.signal))};
    return {jobId:task.jobId};
  }
  async function cancel(jobId:string){
    if(active?.task.jobId!==jobId)return false;
    active.controller.abort();
    await active.settled;
    return true;
  }
  ctx.subscriptions.push({async dispose(){
    closed=true;
    if(active)await cancel(active.task.jobId);
    history.clear();
  }});
  function updateDictionary(value:unknown){
    const imported=dictionaryInput.parse(value);
    const next=[...new Map([...overrides,...imported].map(row=>[row.tag,row])).values()];
    const validated=dictionaryInput.parse(next);
    if(Buffer.byteLength(JSON.stringify(validated))>4*1024**2)throw new Error('本地词库超过 4 MiB');
    const updated=createDictionary(validated);
    ctx.settings.set('dictionaryRows',validated);
    overrides=validated;
    dictionary=updated;
    return {imported:imported.length,total:overrides.length};
  }
  return {start,cancel,updateDictionary,get:(id:string)=>history.get(id),latest:()=>[...history.values()].at(-1)??null,
    search:(q:string,limit?:number)=>dictionary.search(q,limit,counts)};
}
