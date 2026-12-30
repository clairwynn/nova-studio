import { pinnedFetch } from './publicProbe.js';
import type { FetchLike } from './types.js';
import { validateRedirectLocation } from './urlGuard.js';
import { loginPath } from './sourceProbe.js';

export const origins={hf:'https://huggingface.co',modelscope:'https://modelscope.cn',civitai:'https://civitai.com'} as const;
export class CatalogError extends Error {
  constructor(readonly status:number,detail:string){super(detail);}
}

export async function boundedBody(response:Response,max:number){
  const declared=Number(response.headers.get('content-length'));
  if(declared>max||!response.body){
    await response.body?.cancel();
    throw new CatalogError(422,'源站响应为空或超过校验上限');
  }
  const reader=response.body.getReader(),blocks:Uint8Array[]=[];
  let bytes=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      bytes+=value.length;
      if(bytes>max)throw new CatalogError(422,'源站响应超过校验上限');
      blocks.push(value);
    }
  }finally{await reader.cancel().catch(()=>{});}
  return Buffer.concat(blocks,bytes);
}

export function catalogTransport(fetcher:FetchLike=pinnedFetch){
  async function request(url:URL,init:RequestInit,token?:string,file=false){
    const auth=new Headers(init.headers);
    if(token){
      if(!Object.values(origins).some(origin=>origin===url.origin)||/[\r\n\0]/.test(token))
        throw new CatalogError(400,'源站鉴权配置无效');
      auth.set('Authorization','Bearer '+token);
    }
    const signal=AbortSignal.any([init.signal??new AbortController().signal,AbortSignal.timeout(12_000)]);
    const seen=new Set<string>();
    let current=url;
    const sourceHeaders:Headers[]=[];
    while(seen.size<6&&!seen.has(current.href)){
      seen.add(current.href);
      if(loginPath(current))throw new CatalogError(401,'源站要求登录或授权');
      const response=await fetcher(current.href,{...init,headers:auth,signal,redirect:'manual'});
      if(current.origin===url.origin)sourceHeaders.push(response.headers);
      if([301,302,303,307,308].includes(response.status)){
        await response.body?.cancel();
        const next=response.headers.get('location');
        if(!next)throw new CatalogError(422,'源站重定向缺少目标');
        const checked=validateRedirectLocation(next,current);
        if((!file||init.method==='PUT')&&checked.origin!==url.origin)throw new CatalogError(422,'目录接口跳转到了其他站点');
        if(checked.origin!==current.origin)auth.delete('authorization');
        current=checked;continue;
      }
      if(!response.ok){
        await response.body?.cancel();
        const status=[401,403,404,429].includes(response.status)?response.status:502;
        throw new CatalogError(status,status===404?'找不到模型仓库或文件':status===429?'源站暂时限速':
          status===401||status===403?'源站需要授权或当前凭据不可访问':'源站暂时无法读取');
      }
      const type=response.headers.get('content-type')?.toLowerCase()??'';
      if(type.includes('text/html')||type.includes('application/xhtml+xml')){
        await response.body?.cancel();
        throw new CatalogError(422,'源站返回网页或登录内容');
      }
      const encoding=response.headers.get('content-encoding');
      if(auth.get('accept-encoding')==='identity'&&encoding&&encoding.toLowerCase()!=='identity'){
        await response.body?.cancel();
        throw new CatalogError(422,'源站未提供原始文件字节');
      }
      return {response,sourceHeaders:[...sourceHeaders,response.headers]};
    }
    throw new CatalogError(422,'源站重定向循环或次数超限');
  }
  async function json(url:URL,token?:string,signal?:AbortSignal,body?:unknown,file=false){
    const headers=new Headers({Accept:'application/json'});
    if(body!==undefined)headers.set('Content-Type','application/json');
    const {response}=await request(url,{method:body===undefined?'GET':'PUT',headers,signal,
      body:body===undefined?undefined:JSON.stringify(body)},token,file);
    const text=(await boundedBody(response,8*1024**2)).toString('utf8');
    try{return {data:JSON.parse(text) as unknown,headers:response.headers};}
    catch{throw new CatalogError(422,'源站没有返回有效的目录 JSON');}
  }
  async function range(url:URL,start:number,end:number,token?:string,signal?:AbortSignal){
    const {response,sourceHeaders}=await request(url,{method:'GET',signal,headers:{
      Range:'bytes='+start+'-'+end,'Accept-Encoding':'identity',
    }},token,true);
    const bounds=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range')??'');
    const total=Number(bounds?.[3]);
    const last=Math.min(end,total-1);
    if(response.status!==206||!bounds||Number(bounds[1])!==start||Number(bounds[2])!==last||
      !Number.isSafeInteger(total)||total<=start){
      await response.body?.cancel();
      throw new CatalogError(422,'源站没有按范围返回文件头');
    }
    const buffer=await boundedBody(response,end-start+1);
    if(buffer.length!==last-start+1)throw new CatalogError(422,'文件头响应不完整');
    return {buffer,total,headers:response.headers,sourceHeaders};
  }
  async function bytes(url:URL,max:number,token?:string,signal?:AbortSignal){
    const {response,sourceHeaders}=await request(url,{method:'GET',signal,headers:{'Accept-Encoding':'identity'}},token,true);
    if(response.status!==200||response.headers.has('content-range')){
      await response.body?.cancel();
      throw new CatalogError(422,'源站没有返回完整文件');
    }
    const buffer=await boundedBody(response,max),length=response.headers.get('content-length');
    if(length!==null&&(!/^\d+$/.test(length)||Number(length)!==buffer.length))
      throw new CatalogError(422,'配置或索引文件响应不完整');
    return {buffer,sourceHeaders};
  }
  return {json,range,bytes};
}
