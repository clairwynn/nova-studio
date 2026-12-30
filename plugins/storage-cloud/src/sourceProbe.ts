import type { CheckAccessResponse,FetchLike,ProbeMetadata } from './types.js';
import { sanitizeSecretText,validateRedirectLocation } from './urlGuard.js';

export const loginPath=(url:URL)=>/(?:^|\/)(?:login|log-in|signin|sign-in|sign_in|sign_up|oauth\/authorize|oauth2\/authorize|gated)(?:\/|$)/i.test(
  decodeURIComponent(url.pathname));

function bytes(raw:string|null){
  if(raw===null||!/^\d+$/.test(raw))return undefined;
  const value=Number(raw);
  return Number.isSafeInteger(value)?value:undefined;
}

export function strongETag(value:string|null){
  return value&&/^"[\x21\x23-\x7e]{1,256}"$/.test(value)?value:undefined;
}

export function probeMetadata(headers:Headers,secrets:readonly (string|undefined)[]=[]):ProbeMetadata{
  const commit=headers.get('x-repo-commit');
  const range=/^bytes \d+-\d+\/(\d+)$/.exec(headers.get('content-range')??'');
  const disposition=headers.get('content-disposition');
  const contentType=headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  const safeTag=(raw:string|null)=>raw&&sanitizeSecretText(raw,secrets)===raw?strongETag(raw):undefined;
  const etag=safeTag(headers.get('x-linked-etag'))??safeTag(headers.get('etag'));
  return {contentLength:bytes(range?.[1]??headers.get('content-length')),
    linkedSize:bytes(headers.get('x-linked-size')),
    repoCommit:commit&&/^[a-f0-9]{40,64}$/i.test(commit)?commit.toLowerCase():undefined,etag,
    contentType:contentType&&/^[a-z0-9][a-z0-9.+/-]{1,120}$/.test(contentType)?contentType:undefined,
    contentDisposition:disposition?sanitizeSecretText(disposition,secrets).slice(0,512):undefined};
}

export function mergeProbeMetadata(early:ProbeMetadata,next:ProbeMetadata):ProbeMetadata{
  return {repoCommit:early.repoCommit??next.repoCommit,linkedSize:early.linkedSize??next.linkedSize,
    contentLength:next.contentLength??early.contentLength,etag:next.etag??early.etag,
    contentType:next.contentType??early.contentType,contentDisposition:next.contentDisposition??early.contentDisposition};
}

function mismatchedIdentity(early:ProbeMetadata,next:ProbeMetadata,terminal:boolean){
  return !!(early.repoCommit&&next.repoCommit&&early.repoCommit!==next.repoCommit||
    early.linkedSize!==undefined&&next.linkedSize!==undefined&&early.linkedSize!==next.linkedSize||
    terminal&&early.linkedSize!==undefined&&next.contentLength!==undefined&&early.linkedSize!==next.contentLength||
    terminal&&next.linkedSize!==undefined&&next.contentLength!==undefined&&next.linkedSize!==next.contentLength);
}

export async function probeSource(target:string,headers:HeadersInit,fetcher:FetchLike,signal:AbortSignal,
  followRedirects:boolean,secrets:readonly (string|undefined)[]):Promise<Omit<CheckAccessResponse,'endpoint'>>{
  let current=new URL(target),auth=new Headers(headers),metadata:ProbeMetadata={};
  let method:'HEAD'|'GET'='HEAD';
  const visited=new Set([current.href]);
  const maxHops=5;
  for(let hop=0;hop<=maxHops;hop++){
    if(loginPath(current))return {ok:false,statusCode:401,detail:'源站跳转至登录或授权页面'};
    const send=async(requestMethod:'HEAD'|'GET')=>{
      const sent=new Headers(auth);
      if(requestMethod==='GET'){sent.set('Range','bytes=0-0');sent.set('Accept-Encoding','identity');}
      const res=await fetcher(current.href,{method:requestMethod,headers:sent,signal,redirect:'manual'});
      await res.body?.cancel();
      return res;
    };
    let res=await send(method);
    if(method==='HEAD'&&(res.status===403||res.status===405)){
      method='GET';
      res=await send(method);
    }
    const nextMeta=probeMetadata(res.headers,secrets);
    const statusCode=res.status;
    if(statusCode>=200&&statusCode<300){
      if(nextMeta.contentType==='text/html'||nextMeta.contentType==='application/xhtml+xml')
        return {ok:false,statusCode,detail:'源站返回 HTML 页面，无法确认模型文件或仓库'};
      if(mismatchedIdentity(metadata,nextMeta,true))
        return {ok:false,statusCode:409,detail:'重定向前后源站文件的版本或字节数不一致'};
      if(statusCode===206&&!/^bytes 0-0\/[1-9]\d*$/.test(res.headers.get('content-range')??''))
        return {ok:false,statusCode,detail:'源站返回无效的探测字节范围'};
      if(statusCode===204||(nextMeta.contentLength===0&&nextMeta.linkedSize===undefined))
        return {ok:false,statusCode,detail:'源站返回空内容'};
      return {ok:true,statusCode,detail:'源站可访问（HTTP '+statusCode+'）',metadata:mergeProbeMetadata(metadata,nextMeta)};
    }
    if([301,302,303,307,308].includes(statusCode)){
      const location=res.headers.get('location');
      if(!location)return {ok:false,statusCode,detail:'源站重定向缺少目标'};
      let next:URL;
      try{next=validateRedirectLocation(location,current);}
      catch{return {ok:false,statusCode,detail:'重定向目标命中安全拦截策略'};}
      if(loginPath(next))return {ok:false,statusCode:401,detail:'源站跳转至登录或授权页面'};
      const carry={repoCommit:nextMeta.repoCommit,linkedSize:nextMeta.linkedSize,etag:nextMeta.etag};
      if(mismatchedIdentity(metadata,carry,false))
        return {ok:false,statusCode:409,detail:'重定向返回了互相冲突的源站版本或字节数'};
      metadata=mergeProbeMetadata(metadata,carry);
      if(!followRedirects)return {ok:true,statusCode,detail:'源站可访问（HTTP '+statusCode+' 重定向）',metadata};
      if(visited.has(next.href))return {ok:false,statusCode,detail:'重定向目标存在循环跳转，已拦截'};
      if(hop===maxHops)return {ok:false,statusCode,detail:'重定向次数超过安全上限，已拦截'};
      if(next.origin!==current.origin)auth=new Headers();
      visited.add(next.href);
      current=next;
      continue;
    }
    const detail=statusCode===401||statusCode===403?'源站鉴权失败或模型受限':
      statusCode===404?'目标仓库或文件不存在':'源站返回异常状态';
    return {ok:false,statusCode,detail:detail+'（HTTP '+statusCode+'）'};
  }
  return {ok:false,detail:'重定向次数超过安全上限，已拦截'};
}
