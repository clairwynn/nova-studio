import {lookup} from 'node:dns/promises';
import {request} from 'node:https';
import {isBlockedHostname,validateHttpUrl} from './urlGuard.js';

/** DNS resolution and the actual socket use the same checked address, including at redirect hops. */
export async function head(input:string,init?:RequestInit){
  const url=validateHttpUrl(input,'重定向与源站', true);
  const host=url.hostname.replace(/^\[|\]$/g,'');
  const signal=init?.signal??undefined;
  signal?.throwIfAborted();
  const rows=await lookup(host,{all:true});
  if(!rows.length||rows.some(r=>isBlockedHostname(r.address)))throw new Error('域名解析到受限网络');
  const pin=rows.find(r=>r.family===4)??rows[0]!;
  signal?.throwIfAborted();
  return new Promise<Response>((resolve,reject)=>{
    const req=request(url,{method:'HEAD',signal,agent:false,family:pin.family,
      lookup:(_host,_options,done)=>done(null,pin.address,pin.family),
      headers:Object.fromEntries(new Headers(init?.headers))},reply=>{
        const status=reply.statusCode??0;
        reply.resume();
        if(status<200||status>599){reject(new Error('无效响应'));return;}
        resolve(new Response(null,{status,headers:reply.headers.location?{location:reply.headers.location}:{}}));
      });
    req.once('error',()=>reject(new Error('无法连接源站')));
    req.end();
  });
}
