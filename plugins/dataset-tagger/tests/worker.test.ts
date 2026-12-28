import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { frames, recognize } from '../src/local.js';
import { SettingsInput } from '../src/settings.js';

// An opt-in CPU integration test. Its fixtures contain only synthetic colors.
it.runIf(process.env.STELAXIS_TAG_FIXTURE)('runs NHWC BGR inference and samples only the requested range',async()=>{
  const file=(name:string)=>path.join(process.env.STELAXIS_TAG_FIXTURE!,name);
  const p=SettingsInput.parse({backendId:'wd14',python:process.env.STELAXIS_TAG_PYTHON,
    onnx:file('colors.onnx'),csv:file('labels.csv'),interval:1,threshold:0.5});
  const s=new AbortController().signal;
  expect(await recognize(p,readFileSync(file('red.png')),s)).toEqual(['red']);
  expect(await recognize(p,readFileSync(file('alpha.png')),s)).toEqual(['blue','red']);
  const imgs=await frames(p,file('clip.mp4'),{start:0.25,end:3.2},s);
  expect(imgs).toHaveLength(3);
  expect(new Set(imgs).size).toBe(3);
  expect(imgs.every(x=>x.startsWith('data:image/jpeg;base64,/9j/'))).toBe(true);
},90000);
