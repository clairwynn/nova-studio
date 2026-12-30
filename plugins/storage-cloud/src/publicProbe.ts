import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { Readable } from 'node:stream';
import { isBlockedHostname,validateHttpUrl } from './urlGuard.js';

/** A checked DNS address is bound to the connection, without a proxy or automatic redirects. */
export async function pinnedFetch(input:string,init?:RequestInit){
  const url=validateHttpUrl(input,'重定向与源站',true);
  const host=url.hostname.replace(/^\[|\]$/g,'');
  const signal=init?.signal??undefined;
  const method=init?.method==='PUT'?'PUT':init?.method==='GET'?'GET':'HEAD';
  const payload=method==='PUT'&&typeof init?.body==='string'?init.body:undefined;
  if(method==='PUT'&&(url.origin!=='https://modelscope.cn'||url.pathname!=='/api/v1/dolphin/models'||
    payload===undefined||Buffer.byteLength(payload)>16_384))throw new Error('无效目录写入请求');
  const headers=new Headers(init?.headers);
  if(payload!==undefined)headers.set('Content-Length',String(Buffer.byteLength(payload)));
  signal?.throwIfAborted();
  const rows=await lookup(host,{all:true});
  if(!rows.length||rows.some(row=>isBlockedHostname(row.address)))throw new Error('域名解析到受限网络');
  const pin=rows.find(row=>row.family===4)??rows[0]!;
  signal?.throwIfAborted();
  return new Promise<Response>((resolve,reject)=>{
    const req=request(url,{method,signal,agent:false,family:pin.family,
      lookup:(_host,options,done)=>{
        if(options&&typeof options==='object'&&options.all)done(null,[{address:pin.address,family:pin.family}]);
        else done(null,pin.address,pin.family);
      },
      headers:Object.fromEntries(headers)},reply=>{
        const status=reply.statusCode??0;
        if(status<200||status>599){reply.destroy();reject(new Error('无效响应'));return;}
        const headers=new Headers();
        for(const [key,value] of Object.entries(reply.headers)){
          if(typeof value==='string')headers.set(key,value);
        }
        const bodyAllowed=method!=='HEAD'&&status!==204&&status!==205&&status!==304;
        if(!bodyAllowed)reply.resume();
        const body=bodyAllowed?Readable.toWeb(reply) as ReadableStream<Uint8Array>:null;
        resolve(new Response(body,{status,headers}));
      });
    req.once('error',()=>reject(new Error('无法连接源站')));
    req.end(payload);
  });
}
