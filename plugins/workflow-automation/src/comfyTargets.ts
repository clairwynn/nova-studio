import type { PluginContext } from '@stelaxis/plugin-sdk';

export async function activeComfyTargets(ctx:PluginContext){
  const ports=ctx.registry.listComfyWorkloads?.()??[ctx.registry.getComfyWorkload?.()].filter(port=>port!=null);
  const targets=await Promise.all(ports.map(port=>port.listActiveInstances()));
  const unique=new Map<string,{id:string;label:string}>();
  for(const instance of targets.flat()){
    if(!instance.instanceId||unique.has(instance.instanceId))continue;
    unique.set(instance.instanceId,{id:instance.instanceId,label:instance.sessionName+' · '+instance.hardware});
  }
  return [...unique.values()];
}
