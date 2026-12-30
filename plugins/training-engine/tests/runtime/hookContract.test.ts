import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { parseTrainConfig } from '../../src/config/index.js';
import { ExecutionApprovals, executionReview } from '../../src/hooks/executionApprovals.js';
import { testHook } from '../../src/hooks/hookTest.js';
import { TemplateStore } from '../../src/scriptMode/templateStore.js';
import { createTelemetryParser } from '../../src/telemetry/parser.js';
import { trainingDiagnostic } from '../../src/telemetry/diagnostics.js';

it('separates syntax checking from approved sandbox execution', async () => {
  const config = parseTrainConfig({mode:'script', scriptMode:{launchCommand:'python fixture.py'},
    datasets:[{id:'fixture'}], hooks:[{stage:'pre_train',language:'python',script:'print(1)'}]});
  const review = executionReview(config);
  const request = {config, sha256:review.sha256, hookIndex:0};
  const signal = new AbortController().signal;
  const approvals = new ExecutionApprovals();
  const run = vi.fn().mockResolvedValue('__STELAXIS_HOOK_TEST__ ' + JSON.stringify({code:1,stdout:'',stderr:'syntax error',elapsedMs:4}));
  const port = {run,isolatedExecution:false};
  try {
    await expect(testHook(request,approvals,port,signal)).resolves.toMatchObject({ok:false,stderr:'syntax error',mode:'syntax'});
    await expect(testHook({...request,mode:'sandbox'},approvals,port,signal)).rejects.toThrow('只提供语法');
    await expect(testHook({...request,mode:'sandbox'},approvals,{...port,isolatedExecution:true},signal)).rejects.toThrow('尚未确认');
    await expect(testHook({...request,sha256:'0'.repeat(64)},approvals,port,signal)).rejects.toThrow('已变化');
    expect(run).toHaveBeenCalledTimes(1);
  } finally { approvals.close(); }
});

it('keeps valid templates visible and makes corrupt owned data removable', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'training-template-inventory-'));
  try {
    fs.writeFileSync(path.join(root,'bad.json'), '{');
    const store = new TemplateStore(root);
    await store.save({id:'good',name:'Owned fixture',scriptMode:{launchCommand:'python fixture.py'}});
    expect((await store.inventory()).damagedTemplates).toEqual([{id:'bad',file:'bad.json',reason:'invalid_content',removable:true}]);
    expect((await store.list()).some(row => row.id === 'good')).toBe(true);
    expect(await store.remove('bad')).toBe(true);
    expect((await store.inventory()).damagedTemplates).toEqual([]);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

it('reports bounded legacy telemetry and concrete environment and artifact diagnostics', () => {
  const parse = createTelemetryParser({ stepRegex:'step (\\d+)/(\\d+)', lossRegex:'loss=([0-9.]+)' });
  const line = 'x'.repeat(600) + ' step 20/30 loss=0.2 lr=0.0002 grad_norm=0.5 vram=8 epoch=3 1.2 it/s';
  expect(parse(line)).toMatchObject({step:20,totalSteps:30,loss:0.2,lr:0.0002,gradNorm:0.5,vramUsedGb:8,epoch:3,speedText:'1.2 it/s'});
  expect(trainingDiagnostic(parse('STELAXIS_ENV_ISSUE:bf16')!)).toMatchObject({code:'BF16_UNSUPPORTED'});
  expect(trainingDiagnostic({status:'failed',error:'SCRIPT_OUTPUT_EMPTY'})?.title).toBe('没有可交付权重');
  expect(trainingDiagnostic(parse('RuntimeError: CUDA out of memory')!)?.code).toBe('CUDA_OOM');
});
