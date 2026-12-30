import { defineServerPlugin, type PluginRouteDefinition, type PluginHttpRequest } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import { Rewrite, Start, tagJobs } from './job.js';
import { backends, SettingsInput } from './settings.js';

export default defineServerPlugin({
  activate(ctx){
    const jobs=tagJobs(ctx);
    if(!ctx.registry.registerDatasetTaggerProvider)throw new Error('宿主不支持打标');
    ctx.registry.registerDatasetTaggerProvider({
      id:ctx.pluginId,listBackends:async()=>jobs.config.list(),startTagJob:jobs.start,
      cancelTagJob:jobs.cancel,rewriteCaption:jobs.rewrite,
    });
    function route(method:PluginRouteDefinition['method'],path:string,run:(r:PluginHttpRequest)=>unknown){
      ctx.registerRoute({method,path,async handler(r){
        try{
          const body=await run(r);
          return body==null?{status:404,body:{error:'任务不存在'}}:{body};
        }catch(err){
          return {status:400,body:{error:err instanceof z.ZodError?'打标参数无效':
            err instanceof Error?err.message.slice(0,240):'打标服务不可用'}};
        }
      }});
    }
    route('GET','/backends',()=>({backends:jobs.config.list()}));
    route('GET','/settings',r=>jobs.config.show(z.enum(backends).parse(r.query.backendId??'wd14')));
    route('PUT','/settings',r=>jobs.config.save(SettingsInput.parse(r.body)));
    route('POST','/jobs',r=>jobs.start(Start.parse(r.body)));
    route('GET','/jobs',r=>({job:jobs.latest(z.string().min(1).parse(r.query.datasetId))??null}));
    route('GET','/jobs/:jobId',r=>jobs.get(z.string().uuid().parse(r.params.jobId)));
    route('POST','/jobs/:jobId/cancel',async r=>{
      z.object({}).strict().parse(r.body??{});
      return {cancelled:await jobs.cancel(z.string().uuid().parse(r.params.jobId))};
    });
    route('POST','/rewrite',r=>jobs.rewrite(Rewrite.parse(r.body),r.signal));
  },
});
