import { describe,expect,it,vi } from 'vitest';
import type { LossHistoryPoint,RunRecord } from '@stelaxis/plugin-sdk';
import { trainingHistory, updateTrainingCurve } from '../src/trainingCurve.js';
import {onEvent,mergeControlReceipt,type Watch } from '../src/v3/observe.js';

describe('full-run curve and late receipts',()=>{
  it('keeps the earliest point, later extrema and validation minimum after the recent ring rolls over',()=>{
    let metrics:RunRecord['metrics']={};
    let tail:LossHistoryPoint[]=[];
    for(let step=1;step<=2400;step++){
      const point={step,loss:step===74?100:2,validationLoss:step===177?0.1:3};
      const summary=updateTrainingCurve(metrics,point);
      tail=[...tail,point].slice(-200);
      metrics={...metrics,...summary,lossHistory:tail};
      if(step===400)metrics=JSON.parse(JSON.stringify(metrics));
    }
    const retained=trainingHistory(metrics);
    expect(retained[0]?.step).toBe(1);
    expect(retained.at(-1)?.step).toBe(2400);
    expect(retained.some(p=>p.step===74&&p.loss===100)).toBe(true);
    expect(retained.some(p=>p.step===177&&p.validationLoss===0.1)).toBe(true);
    expect(retained.length).toBeLessThan(460);
  });
  it('processes a late receipt while leaving current step and loss intact',async()=>{
    const run={metrics:{step:30,loss:0.5}};
    const update=vi.fn();
    const emit=vi.fn();
    const wakePoll=vi.fn();
    const watch={id:'fixture',ctrl:{wakePoll,abort:new AbortController()},engine:{},
      ctx:{runs:{getRun:()=>run,updateRun:update},events:{emit}}} as unknown as Watch;
    const ack={kind:'save_now',requestId:'saved',status:'applied'} as const;
    await onEvent(watch,{step:10,loss:1.2,controlAck:ack,alert:'GRAD_EXPLODE'});
    expect(update).toHaveBeenCalledWith('fixture',{metrics:{controls:[ack]}});
    expect(wakePoll).toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({type:'train.health.alert',step:10}));
    expect(mergeControlReceipt([ack],{...ack,status:'duplicate'})).toEqual([ack]);
  });
});
