import { it, expect } from 'vitest';
import { mergeRunMetrics, normalizeRunMetrics } from '../src/runs/runMetrics.js';

it('persists scalar and grouped training observations, rejecting invalid and unbounded values',()=>{
  const p={step:1,loss:0,lr:0,lrMap:{main:0,upper:1e-5},vramUsedGb:0,gpuUtilPct:0,secondsPerStep:1,gradNorm:0};
  const full=mergeRunMetrics({}, {lossHistory:[p]});
  expect(normalizeRunMetrics(JSON.parse(JSON.stringify(full))).lossHistory).toEqual([p]);
  const dropped=normalizeRunMetrics({lossHistory:[{...p,gpuUtilPct:101,gradNorm:Infinity,secondsPerStep:-1,
    lrMap:{broken:NaN,invalid:-2,constructor:5}}]}).lossHistory?.[0];
  expect(dropped).toEqual({step:1,loss:0,lr:0,vramUsedGb:0});
  const many=Object.fromEntries(Array.from({length:100},(_,i)=>['layer_'+i,1e-6]));
  const window=mergeRunMetrics(full,{lossHistory:Array.from({length:201},(_,i)=>({...p,step:i+1,lrMap:many}))}).lossHistory!;
  expect(window).toHaveLength(200);
  expect(window[0]?.step).toBe(2);
  expect(Object.keys(window[0]!.lrMap!)).toHaveLength(64);
});
