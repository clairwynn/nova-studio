import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createLocalRuntime, frames } from '../src/local.js';
import { SettingsInput } from '../src/settings.js';

// An opt-in CPU integration test. Its fixtures contain only synthetic colors.
vi.mock('node:child_process', async original=>{
  const actual=await original<typeof import('node:child_process')>();
  return {...actual,spawn:vi.fn(actual.spawn)};
});

it.runIf(process.env.STELAXIS_TAG_FIXTURE)('runs NHWC BGR inference and samples only the requested range',async()=>{
  const file=(name:string)=>path.join(process.env.STELAXIS_TAG_FIXTURE!,name);
  const p=SettingsInput.parse({backendId:'wd14',python:process.env.STELAXIS_TAG_PYTHON,
    onnx:file('colors.onnx'),csv:file('labels.csv'),interval:1,threshold:0.5});
  const s=new AbortController().signal;
  const {spawn}=await import('node:child_process');
  const runtime=createLocalRuntime();
  try{
    const red=readFileSync(file('red.png')),alpha=readFileSync(file('alpha.png'));
    for(let i=0;i<100;i++){
      expect(await runtime.recognize(p,i%2?alpha:red,s)).toEqual({
        tags:i%2?['blue','red']:['red'],provider:'CPUExecutionProvider',
      });
    }
    expect(spawn).toHaveBeenCalledTimes(1);
  }finally{await runtime.stop();}
  const imgs=await frames(p,file('clip.mp4'),{start:0.25,end:3.2},s);
  expect(imgs).toHaveLength(3);
  expect(new Set(imgs).size).toBe(3);
  expect(imgs.every(x=>x.startsWith('data:image/jpeg;base64,/9j/'))).toBe(true);
},90000);

it.runIf(process.env.STELAXIS_TAG_FIXTURE)('terminates the active WD14 process when inference is cancelled',async()=>{
  const {spawn}=await import('node:child_process');
  const file=(name:string)=>path.join(process.env.STELAXIS_TAG_FIXTURE!,name);
  const profile=SettingsInput.parse({backendId:'wd14',python:process.env.STELAXIS_TAG_PYTHON,
    onnx:file('colors.onnx'),csv:file('labels.csv')});
  const runtime=createLocalRuntime(),controller=new AbortController();
  try{
    const starting=runtime.recognize(profile,readFileSync(file('red.png')),controller.signal);
    const rejected=expect(starting).rejects.toThrow('取消');
    await new Promise<void>(resolve=>setImmediate(resolve));
    const child=vi.mocked(spawn).mock.results.at(-1)?.value;
    expect(child?.pid).toBeGreaterThan(0);
    controller.abort();
    await rejected;
    expect(child?.exitCode!==null||child?.signalCode!==null).toBe(true);
  }finally{await runtime.stop();}
},30_000);
