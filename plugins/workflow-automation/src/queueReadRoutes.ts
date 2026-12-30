import type { PluginContext, PluginRouteDefinition } from '@stelaxis/plugin-sdk';
import type { WorkflowScheduler } from './scheduler.js';
import { listAvailableDatasets } from './computeGate.js';
import { activeComfyTargets } from './comfyTargets.js';

export function registerQueueReads(ctx:PluginContext,scheduler:WorkflowScheduler,safeRead:(handler:PluginRouteDefinition['handler'])=>PluginRouteDefinition['handler']){
  ctx.registerRoute({method:'GET',path:'/comfy-targets',handler:safeRead(async()=>({
    body:{ok:true,items:await activeComfyTargets(ctx)},
  }))});
  ctx.registerRoute({ method: 'GET', path: '/state', handler: safeRead(() => ({ body: scheduler.getSnapshot() })) });
  ctx.registerRoute({
    method: 'GET',
    path: '/datasets',
    handler: safeRead(async () => ({ body: { ok: true, ...(await listAvailableDatasets(ctx)) } })),
  });
  ctx.registerRoute({
    method: 'GET',
    path: '/queue',
    handler: safeRead(() => {
      const s = scheduler.getSnapshot();
      return { body: { ok: true, items: s.items, counts: s.counts, paused: s.paused, pauseReason: s.pauseReason } };
    }),
  });
}
