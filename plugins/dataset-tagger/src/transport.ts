import { request as local } from 'node:http';
import { request as secure } from 'node:https';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { z } from 'zod';
import { endpoint, type Profile } from './settings.js';

const blocked=new BlockList(), v6Global=new BlockList();
for(const range of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16','172.16.0.0/12',
  '192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16','198.18.0.0/15','198.51.100.0/24',
  '203.0.113.0/24','224.0.0.0/3']){
  const [ip,bits]=range.split('/');
  blocked.addSubnet(ip!,Number(bits),'ipv4');
}
v6Global.addSubnet('2000::',3,'ipv6');
blocked.addSubnet('2001::',23,'ipv6');
blocked.addSubnet('2001:db8::',32,'ipv6');
blocked.addSubnet('2002::',16,'ipv6');
export function publicAddress(address:string){
  const family=isIP(address);
  return family===4?!blocked.check(address,'ipv4'):family===6&&v6Global.check(address,'ipv6')&&!blocked.check(address,'ipv6');
}

const Reply=z.object({choices:z.array(z.object({message:z.object({content:z.string().trim().min(1).max(65000)})})).min(1)});
export async function complete(p:Profile,prompt:string,images:string[],cancel:AbortSignal):Promise<string>{
  const remote=p.backendId==='api',url=new URL(endpoint(p.backendId,p.baseUrl)+'/chat/completions');
  const signal=AbortSignal.any([cancel,AbortSignal.timeout(90_000)]);
  signal.throwIfAborted();
  const records=remote?await lookup(url.hostname,{all:true}):[];
  if(remote&&(!records.length||!records.every(r=>publicAddress(r.address))))throw new Error('外部地址解析到非公网位置');
  signal.throwIfAborted();
  const pin=records.find(r=>r.family===4)??records[0];
  const content=images.length?[{type:'text',text:prompt},...images.map(data=>({type:'image_url',image_url:{url:data}}))]:prompt;
  const body=Buffer.from(JSON.stringify({model:p.model,messages:[{role:'user',content}],max_tokens:1200,stream:false}));
  if(body.length>64*1024**2)throw new Error('请求超过 64 MiB');
  const post=url.protocol==='https:'?secure:local;
  return new Promise((resolve,reject)=>{
    const fail=()=>reject(new Error(signal.aborted?'请求已取消或超时':'接口响应异常，请检查模型、接口地址与凭据'));
    const req=post(url,{method:'POST',agent:false,signal,family:pin?.family,
      lookup:pin?(_name,_opts,done)=>done(null,pin.address,pin.family):undefined,
      headers:{'content-type':'application/json','content-length':body.length,
        ...(p.apiKey?{authorization:'Bearer '+p.apiKey}:{})}},res=>{
      if(res.statusCode!==200){
        res.destroy();reject(new Error('打标接口返回 HTTP '+res.statusCode));return;
      }
      let value='';
      res.setEncoding('utf8');
      res.on('data',(x:string)=>{
        value+=x;
        if(value.length>1024**2){res.destroy();fail();}
      });
      res.on('error',fail);
      res.on('aborted',fail);
      res.once('end',()=>{
        try{
          const text=Reply.parse(JSON.parse(value)).choices[0]!.message.content;
          if(p.apiKey&&text.includes(p.apiKey))return fail();
          resolve(text);
        }catch{fail();}
      });
    });
    req.on('error',fail);
    req.end(body);
  });
}
