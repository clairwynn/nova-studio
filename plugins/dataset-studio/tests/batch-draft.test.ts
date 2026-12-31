import { expect,it } from 'vitest';
import { batchPayload,checkedBatch,checkingBatch,emptyBatch,reviseBatch,type BatchPreview } from '../src/batchDraft.js';
import { appendCaptionTag } from '../src/CaptionEditor.js';

const preview:BatchPreview={
  previewId:'a'.repeat(64),affectedCount:2,
  previews:['circle','square'].map(shape=>({filename:shape+'.png',before:shape,after:'swatch_round_07, '+shape})),
};

it('keeps the trigger word when the target changes but requires a fresh confirmation receipt',()=>{
  const draft=reviseBatch(emptyBatch(),{word:'swatch_round_07'});
  expect(batchPayload(draft,[],false)).toBeUndefined();
  const pending=checkingBatch(draft);
  const ready=checkedBatch(pending,pending,preview);
  expect(batchPayload(ready,[],false)).toEqual({
    action:'prepend_trigger',triggerWord:'swatch_round_07',files:undefined,dryRun:false,preview:preview.previewId,
  });
  const changed=reviseBatch(ready);
  expect(changed).toMatchObject({word:draft.word,check:'expired'});
  const selected=['circle.png'];
  expect(batchPayload(changed,selected,false)).toBeUndefined();
  expect(batchPayload(changed,selected,true)).toMatchObject({dryRun:true,files:selected,preview:undefined});
  const again=checkingBatch(changed);
  const reply={previewId:'b'.repeat(64),affectedCount:1,previews:preview.previews.slice(0,1)};
  const confirmed=checkedBatch(again,again,reply);
  expect(batchPayload(confirmed,selected,false)).toMatchObject({files:selected,preview:reply.previewId});
});

it('ignores a late preview after an edit, a reverted edit or a refresh',()=>{
  const draft=reviseBatch(emptyBatch('replace'),{word:'circle',replace:'round'});
  const pending=checkingBatch(draft);
  for(const changed of [reviseBatch(pending),reviseBatch(pending,{replace:'ball'}),
    reviseBatch(pending,{action:'remove'}),reviseBatch(reviseBatch(pending,{word:'x'}),{word:'circle'})]){
    const after=checkedBatch(changed,pending,preview);
    expect(after).toBe(changed);
    expect(batchPayload(after,[],false)).toBeUndefined();
  }
  const ready=checkedBatch(pending,pending,preview);
  const removed=reviseBatch(ready,{action:'remove'});
  expect(batchPayload(removed,[],false)).toBeUndefined();
  expect(batchPayload(removed,[],true)).toMatchObject({action:'replace',find:'circle',replaceWith:''});
  expect(batchPayload(reviseBatch(ready,{replace:'other'}),[],false)).toBeUndefined();
  expect(batchPayload(reviseBatch(ready,{word:'other'}),[],false)).toBeUndefined();
});

it('never confirms an empty result or a missing or truncated preview',()=>{
  const pending=checkingBatch(reviseBatch(emptyBatch(),{word:'shape'}));
  for(const invalid of [{...preview,previewId:''},{...preview,previews:[]}]){
    const refused=checkedBatch(pending,pending,invalid);
    expect(refused.error).toContain('重新预览');
    expect(batchPayload(refused,[],false)).toBeUndefined();
  }
  const noChanges=checkedBatch(pending,pending,{...preview,affectedCount:0,previews:[]});
  expect(noChanges.error).toBeUndefined();
  expect(batchPayload(noChanges,[],false)).toBeUndefined();
});

it('adds a dictionary result to the latest text without discarding edits made during lookup',async()=>{
  let current='circle';
  const result=Promise.resolve('lavender').then(tag=>{current=appendCaptionTag(tag)(current);});
  current='circle，阴影, circle';
  await result;
  expect(current).toBe('circle，阴影, circle, lavender');
  expect(appendCaptionTag('阴影')(current)).toBe(current);
  expect(appendCaptionTag('圆形')('浅色，')).toBe('浅色，圆形');
  expect(appendCaptionTag('圆形')('')).toBe('圆形');
});
