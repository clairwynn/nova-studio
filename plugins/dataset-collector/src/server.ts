import { defineServerPlugin, type PluginRouteDefinition, type PluginHttpRequest } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import { dictionaryInput, parseDictionaryCsv } from './dictionary.js';
import { Filter } from './danbooru.js';
import { collector } from './job.js';

export default defineServerPlugin({
  activate(ctx){
    if(!ctx.registry.registerDatasetCollectorProvider)throw new Error('宿主不支持采集');
    const jobs=collector(ctx);
    const provider={
      id:ctx.pluginId,searchDictionary:async(q:string,n?:number)=>jobs.search(q,n),
      startCollectJob:jobs.start,cancelCollectJob:jobs.cancel,
    };
    ctx.registry.registerDatasetCollectorProvider(provider);
    function route(method:PluginRouteDefinition['method'],path:string,handle:(req:PluginHttpRequest)=>unknown){
      ctx.registerRoute({method,path,async handler(req){
        try{
          const body=await handle(req);
          return body==null?{status:404,body:{error:'未找到采集记录'}}:{body};
        }catch(e){
          return {status:400,body:{error:e instanceof z.ZodError?'采集参数无效':e instanceof Error?e.message:'采集失败'}};
        }
      }});
    }
    route('GET','/albums',async()=>{
      const provider=ctx.registry.getDatasetProvider();
      if(!provider)throw new Error('请启用数据集插件');
      return {albums:(await provider.listDatasets()).map(({id,name})=>({id,name}))};
    });
    route('GET','/dictionary',async req=>{
      const {q,limit}=z.object({q:z.string().max(100).default(''),limit:z.coerce.number().int().positive().max(50).default(15)})
        .parse(req.query);
      return {entries:await provider.searchDictionary(q,limit)};
    });
    route('POST','/dictionary/import',req=>{
      const payload=z.discriminatedUnion('format',[
        z.object({format:z.literal('csv'),text:z.string().max(4*1024**2)}).strict(),
        z.object({format:z.literal('json'),entries:dictionaryInput}).strict(),
      ]).parse(req.body);
      return jobs.updateDictionary(payload.format==='csv'?parseDictionaryCsv(payload.text):payload.entries);
    });
    route('POST','/jobs',r=>jobs.start(Filter.parse(r.body)));
    route('GET','/jobs',()=>({job:jobs.latest()}));
    route('GET','/jobs/:jobId',r=>jobs.get(z.string().uuid().parse(r.params.jobId)));
    route('POST','/jobs/:jobId/cancel',async r=>{
      z.object({}).strict().parse(r.body??{});
      return {cancelled:await jobs.cancel(z.string().uuid().parse(r.params.jobId))};
    });
  },
});
