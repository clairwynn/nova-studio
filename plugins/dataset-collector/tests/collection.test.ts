import { expect, it } from 'vitest';
import type { PluginContext, StelaxisEvent } from '@stelaxis/plugin-sdk';
import { collector } from '../src/job.js';
import { allowed, Filter, network, pageUrl, Throttled, type Post } from '../src/danbooru.js';
import { canonical, search, parseDictionaryCsv } from '../src/dictionary.js';

const input=Filter.parse({targetDatasetDir:'演示',tags:['猫耳','blue eyes'],preset:'character',sort:'favcount',
  minResolution:512,maxCount:3});
const post=(id:number,more:Partial<Post>={}):Post=>({id,file_ext:'png',file_size:4,tag_string:'solo cat_ears blue_eyes',
  rating:'g',image_width:640,image_height:900,file_url:'https://cdn.donmai.us/original/'+id+'.png',...more});
const reply=(data='test',mime='image/png')=>new Response(data,{headers:{'content-type':mime}});
it('normalizes aliases, offers spelling corrections and respects limits',()=>{
  expect(canonical('ネコ')).toBe('ネコ');
  expect(canonical('猫耳朵')).toBe('cat_ears');
  expect(canonical('nekomimi')).toBe('cat_ears');
  expect(search('blue eeys')[0]?.tag).toBe('blue_eyes');
  expect(search('长头发')[0]?.tag).toBe('long_hair');
  expect(search('裙',3)).toHaveLength(3);
  expect(pageUrl(input,2).searchParams.get('tags')).toBe('cat_ears blue_eyes');
  expect(pageUrl({...input,tags:['猫耳']},1).searchParams.get('tags')).toBe('cat_ears order:favcount');
  expect(()=>pageUrl({...input,tags:['cat_ears','blue_eyes','solo']},1)).toThrow('最多');
  expect(()=>Filter.parse({...input,tags:['rating:e']})).toThrow();
  expect(()=>Filter.parse({...input,targetDatasetDir:'../other'})).toThrow();
});
it('applies rating, dimension, file size and preset filters before download',()=>{
  expect(allowed(post(1),input)).toBe(true);
  for(const values of [{rating:'e' as const},{image_width:320},{file_size:40*1024**2},{is_banned:true},
    {tag_string:'solo multiple_girls'},{tag_string:'no_humans'},{tag_string:'solo lowres'}])
    expect(allowed(post(1,values),input)).toBe(false);
  expect(allowed(post(2,{tag_string:'solo sketch'}),{...input,preset:'style'})).toBe(false);
  expect(allowed(post(2,{tag_string:'solo watermark'}),{...input,preset:'denoise'})).toBe(false);
});
it('rejects foreign URLs, redirects, oversized streams, counterfeits and wrong lengths',async()=>{
  let calls=0;
  const client:typeof fetch=async(_u,opts)=>{
    expect(opts?.redirect).toBe('error');
    calls++;
    return [reply('fake','text/html'),reply('short'),new Response('more',{headers:{
      'content-type':'image/png','content-length':String(33*1024**2)}}),new Response(null,{status:302}),
      new Response(null,{status:429})][calls-1]!;
  };
  const api=network(client,0),signal=new AbortController().signal;
  await expect(api.image(post(2,{file_url:'https://unauthorized.example/data/a.png'}),signal)).rejects.toThrow('站点');
  expect(calls).toBe(0);
  for(const reason of ['类型','不一致','过大','302'])await expect(api.image(post(1),signal)).rejects.toThrow(reason);
  await expect(api.image(post(1),signal)).rejects.toBeInstanceOf(Throttled);
});
it('serializes retrieval and honors cancellation during the rate window',async()=>{
  let calls=0;
  const api=network(async()=>{calls++;return reply();},10000);
  const controller=new AbortController();
  await api.image(post(3),controller.signal);
  const waiting=api.image(post(4),controller.signal);
  controller.abort();
  await expect(waiting).rejects.toThrow();
  expect(calls).toBe(1);
});

function testHost(client:typeof fetch,hasRefs=false,saved=new Map<string,unknown>()){
  const writes:string[][]=[],events:StelaxisEvent[]=[];
  const album={
    getDataset:async()=>({id:'演示'}),listMedia:async()=>[{filename:'danbooru_1.png',kind:'image',size:4}],
    readMedia:async()=>({bytes:Buffer.from('same')}),
    collectMedia:async(_id:string,name:string,bytes:Uint8Array,caption:string)=>writes.push([name,caption,Buffer.from(bytes).toString()]),
  };
  let end!:()=>void;
  const done=new Promise<void>(ok=>{end=ok;});
  const ctx={
    settings:{get:(key:string,fallback?:unknown)=>saved.get(key)??fallback,set:(key:string,value:unknown)=>saved.set(key,value)},
    subscriptions:[],registry:{getDatasetProvider:()=>album,listResourceRefs:async()=>hasRefs?[{}]:[]},
    events:{emit:(e:StelaxisEvent)=>{events.push(e);if(e.type==='dataset.collector.progress'&&e.stage!=='running')end();}},
  } as unknown as PluginContext;
  const jobs=collector(ctx,network(client,0));
  return {jobs,writes,events,done,dispose:()=>ctx.subscriptions[0]!.dispose()};
}
it('deduplicates existing ids, existing bytes, a repeated page entry and newly stored bytes',async()=>{
  const seen:string[]=[];
  const {jobs,writes,done}=testHost(async url=>{
    const addr=String(url);
    if(addr.includes('posts.json'))return Response.json([1,2,3,3,4,5].map(n=>post(n)));
    seen.push(addr);
    return reply(addr.endsWith('2.png')?'same':addr.endsWith('5.png')?'next':'data');
  });
  const {jobId}=await jobs.start(input);
  await done;
  expect(writes).toEqual([['danbooru_3.png','solo, cat_ears, blue_eyes','data'],
    ['danbooru_5.png','solo, cat_ears, blue_eyes','next']]);
  expect(seen).toHaveLength(4);
  expect(jobs.get(jobId)).toMatchObject({stage:'completed',duplicates:4,done:2,errors:[]});
  expect(jobs.search('猫耳')[0]?.count).toBe(2);
});
it('sends no request for a dataset already in use',async()=>{
  let calls=0;
  const {jobs,writes,done}=testHost(async()=>{calls++;return reply();},true);
  const {jobId}=await jobs.start(input);
  await done;
  expect(jobs.get(jobId)?.stage).toBe('failed');
  expect(writes).toEqual([]);expect(calls).toBe(0);
});
it('cancels an in-flight image on disable and skips the pair write',async()=>{
  let begin!:()=>void;
  const started=new Promise<void>(ok=>{begin=ok;});
  const {jobs,dispose,writes,events}=testHost(async (url,init)=>{
    if(String(url).includes('posts.json'))return Response.json([post(3)]);
    begin();
    return new Promise((_resolve,reject)=>init?.signal?.addEventListener('abort',()=>reject(new Error('cancel'))));
  });
  await jobs.start(input);
  await started;
  await dispose();
  expect(events.at(-1)).toMatchObject({stage:'cancelled',done:0});expect(writes).toEqual([]);
});

it('persists dictionary updates and usage across plugin activation',async()=>{
  const saved=new Map<string,unknown>();
  const provider:typeof fetch=async url=>String(url).includes('posts.json')?
    Response.json([post(9,{tag_string:'solo my_tag'})]):reply('data');
  const first=testHost(provider,false,saved);
  const result=first.jobs.updateDictionary(parseDictionaryCsv('tag,zh,aliases\nmy_tag,"新, 标签",新名|别名\n'));
  expect(result).toEqual({imported:1,total:1});
  await first.jobs.start({...input,tags:['新名']});
  await first.done;
  expect(first.writes).toHaveLength(1);
  await first.dispose();
  const next=testHost(provider,false,saved);
  expect(next.jobs.search('别名')[0]).toMatchObject({tag:'my_tag',zh:'新, 标签',count:1});
  await next.dispose();
});

it('locally sorts only the fetched two-tag results by the requested metric',async()=>{
  const query:{url?:URL}={};
  const response=network(async url=>{
    query.url=new URL(String(url));
    return Response.json([post(1,{score:1,fav_count:10}),post(2,{score:50,fav_count:5})]);
  },0);
  const fetched=await response.page({...input,sort:'score'},1,new AbortController().signal);
  expect(query.url?.searchParams.get('tags')).toBe('cat_ears blue_eyes');
  expect(fetched.entries.map(x=>x.id)).toEqual([2,1]);
});

it('attributes local readMedia failures separately from remote download errors and does not retry broken local files',async()=>{
  const saved=new Map<string,unknown>(),events:StelaxisEvent[]=[];
  let readCalls=0;
  const album={
    getDataset:async()=>({id:'演示'}),
    listMedia:async()=>[{filename:'broken_local.png',kind:'image',size:4,revision:'r1'}],
    readMedia:async()=>{readCalls++;throw new Error('磁盘只读错误');},
    collectMedia:async()=>{},
  };
  let finish!:()=>void;
  const done=new Promise<void>(ok=>{finish=ok;});
  const ctx={
    settings:{get:(k:string,fb?:unknown)=>saved.get(k)??fb,set:(k:string,v:unknown)=>saved.set(k,v)},
    subscriptions:[],registry:{getDatasetProvider:()=>album,listResourceRefs:async()=>[]},
    events:{emit:(e:StelaxisEvent)=>{events.push(e);if(e.type==='dataset.collector.progress'&&e.stage!=='running')finish();}},
  } as unknown as PluginContext;
  const jobs=collector(ctx,network(async url=>{
    const u=String(url);
    if(u.includes('posts.json'))return Response.json([post(10),post(11),post(12)]);
    if(u.endsWith('11.png'))return new Response(null,{status:500});
    return reply('data');
  },0));
  const {jobId}=await jobs.start(input);
  await done;
  const state=jobs.get(jobId)!;
  expect(readCalls).toBe(1);
  expect(state.errors).toContain('本机校验 · broken_local.png · 磁盘只读错误');
  expect(state.errors).toContain('远端下载 · #11 · 站点返回 HTTP 500');
  expect(state.done).toBe(1);
  await ctx.subscriptions[0]!.dispose();
});

it('handles headerless BOM CSV, large indexed dictionary queries, and Retry-After backoff',async()=>{
  const rows=parseDictionaryCsv('\uFEFFstarry_sky,星空,夜空|star_sky\n');
  expect(rows).toEqual([{tag:'starry_sky',zh:'星空',aliases:['夜空','star_sky']}]);
  const bulk=Array.from({length:2500},(_,i)=>({tag:`custom_tag_${i}`,zh:`测试词_${i}`,aliases:[`alias_${i}`]}));
  const {createDictionary}=await import('../src/dictionary.js');
  const dict=createDictionary([...rows,...bulk]);
  expect(dict.canonical('夜空')).toBe('starry_sky');
  expect(dict.search('alias_2499')[0]?.tag).toBe('custom_tag_2499');
  expect(dict.search('starry_skx')[0]?.tag).toBe('starry_sky');

  const api=network(async()=>new Response(null,{status:429,headers:{'retry-after':' 2 '}}),0);
  await expect(api.image(post(1),new AbortController().signal)).rejects.toThrow('2 秒');
});
