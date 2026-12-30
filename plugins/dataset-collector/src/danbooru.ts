import { setTimeout as pause } from 'node:timers/promises';
import { z } from 'zod';
import { canonical } from './dictionary.js';

const rating=z.enum(['g','s','q','e']);
export const Filter=z.object({
  targetDatasetDir:z.string().trim().min(1).max(180).regex(/^(?![._])[^/\\\0:*?"<>|]+$/u),
  tags:z.array(z.string().trim().min(1).max(128).refine(t=>!/[\x00-\x1f:~*]/.test(t))).min(1).max(12),
  preset:z.enum(['character','style','denoise','none']),
  sort:z.enum(['score','favcount','new']),minResolution:z.number().int().min(0).max(32768).default(0),
  rating:z.array(rating).min(1).max(4).default(['g']),maxCount:z.number().int().min(1).max(500),
}).strict();
export type Query=z.output<typeof Filter>;
const post=z.object({
  id:z.number().int().positive().safe(),rating,image_width:z.number().int().positive(),image_height:z.number().int().positive(),
  tag_string:z.string().max(150000),file_size:z.number().int().positive().optional(),
  file_url:z.string().url().nullable().optional(),file_ext:z.enum(['jpg','jpeg','png','webp']),
  score:z.number().finite().optional(),fav_count:z.number().finite().optional(),
  is_deleted:z.boolean().optional(),is_banned:z.boolean().optional(),is_flagged:z.boolean().optional(),
});
export type Post=z.output<typeof post>;
const limit=32*1024**2;
const common=['lowres','watermark','sample','scan','bad_anatomy','bad_hands','text_focus','jpeg_artifacts','comic'];
const style=[...common,'sketch','lineart','screencap','unfinished','multiple_views','reference_sheet'];

export function allowed(p:Post,q:Query){
  if(p.is_banned||p.is_deleted||p.is_flagged||!p.file_url||(p.file_size??0)>limit||
    Math.min(p.image_width,p.image_height)<q.minResolution||p.image_width*p.image_height>65000000||
    !q.rating.includes(p.rating))return false;
  const tags=new Set(p.tag_string.split(/\s+/));
  if(q.preset==='none')return tags.size>0;
  if((q.preset==='style'?style:common).some(t=>tags.has(t)))return false;
  return q.preset!=='character'||tags.has('solo')&&
    !['multiple_girls','multiple_boys','multiple_others','no_humans','group'].some(t=>tags.has(t));
}

function address(value:string){
  const url=new URL(value);
  if(url.protocol!=='https:'||url.port||url.username||url.password||
    !['danbooru.donmai.us','cdn.donmai.us'].includes(url.hostname))throw new Error('采集地址不属于允许的站点');
  return url;
}
export function canonicalTags(q:Query,normalize=canonical){
  const tags=[...new Set(q.tags.map(normalize))];
  if(tags.some(t=>!t||/[:~*\s]/.test(t)))throw new Error('请只填写普通标签');
  if(tags.length>2)throw new Error('匿名采集最多使用 2 个标签');
  return tags;
}
export function pageUrl(q:Query,page:number,normalize=canonical){
  const url=address('https://danbooru.donmai.us/posts.json');
  const tags=canonicalTags(q,normalize);
  if(q.sort!=='new'&&tags.length<2)tags.push('order:'+q.sort);
  url.searchParams.set('tags',tags.join(' '));
  url.searchParams.set('limit','100');
  url.searchParams.set('page',String(page));
  return url;
}
async function readLimited(r:Response,max:number){
  if(Number(r.headers.get('content-length'))>max||!r.body){
    await r.body?.cancel();throw new Error('响应为空或文件过大');
  }
  const reader=r.body.getReader();
  let total=0;
  const parts:Uint8Array[]=[];
  try{
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      total+=value.byteLength;
      if(total>max)throw new Error('响应超出大小上限');
      parts.push(value);
    }
  }finally{await reader.cancel().catch(()=>{});}
  if(total===0)throw new Error('响应为空');
  return Buffer.concat(parts,total);
}
export class Throttled extends Error{}
export function network(client:typeof fetch=fetch,interval=1150){
  let nextRequest=0;
  let tail:Promise<unknown>=Promise.resolve();
  async function get(url:URL,signal:AbortSignal,mime:string,max:number){
    const wait=nextRequest-Date.now();
    if(wait>0)await pause(wait,undefined,{signal});
    signal.throwIfAborted();
    nextRequest=Date.now()+interval;
    const response=await client(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(45_000)]),
      redirect:'error',credentials:'omit',headers:{'user-agent':'Stelaxis/3.0 (personal dataset collection)',accept:mime}});
    if(response.status!==200||response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()!==mime){
      await response.body?.cancel();
      if(response.status===429){
        const raw=response.headers.get('retry-after')?.trim()??'';
        const requested=!raw?NaN:/^\d+$/.test(raw)?Number(raw)*1000:Date.parse(raw)-Date.now();
        const delay=Math.min(600_000,Math.max(1000,Number.isFinite(requested)?requested:60_000));
        nextRequest=Date.now()+delay;
        throw new Throttled('站点已限速，'+Math.ceil(delay/1000)+' 秒后可重试');
      }
      throw new Error(response.ok?'响应类型不匹配':'站点返回 HTTP '+response.status);
    }
    return readLimited(response,max);
  }
  function getSerial(url:URL,signal:AbortSignal,mime:string,max:number){
    const next=tail.then(()=>get(url,signal,mime,max));
    tail=next.catch(()=>{});
    return next;
  }
  return {
    async page(q:Query,page:number,signal:AbortSignal,normalize=canonical){
      const tags=canonicalTags(q,normalize);
      const bytes=await getSerial(pageUrl(q,page,normalize),signal,'application/json',4*1024**2);
      const raw=z.array(z.unknown()).max(100).parse(JSON.parse(bytes.toString('utf8')));
      const entries=raw.flatMap(item=>{
        const result=post.safeParse(item);
        return result.success&&allowed(result.data,q)?[result.data]:[];
      });
      if(tags.length===2&&q.sort!=='new'){
        const metric=q.sort==='score'?'score':'fav_count';
        entries.sort((a,b)=>(b[metric]??0)-(a[metric]??0));
      }
      return {entries,more:raw.length===100};
    },
    async image(entry:Post,signal:AbortSignal){
      const mime='image/'+(entry.file_ext==='jpg'?'jpeg':entry.file_ext);
      const url=address(entry.file_url!);
      if(!url.pathname.startsWith('/original/')&&!url.pathname.startsWith('/data/'))throw new Error('只接收原图地址');
      const bytes=await getSerial(url,signal,mime,limit);
      if(entry.file_size!==undefined&&entry.file_size!==bytes.length)throw new Error('原图大小与元数据不一致');
      return bytes;
    },
  };
}
