export interface BatchPreview {
  previewId:string;
  affectedCount:number;
  previews:{filename:string;before:string;after:string}[];
}

interface Fields {action:string;word:string;replace:string}
export type BatchDraft=Fields&{check?:'pending'|'expired'|BatchPreview;error?:string};
export function emptyBatch(action='prepend_trigger'):BatchDraft{
  return {action,word:'',replace:''};
}

// Each preview owns one immutable draft. Changing the selection, any file
// revision or any input revokes that request, even if the user changes back.
export function reviseBatch(draft:BatchDraft,patch?:Partial<Fields>):BatchDraft{
  if(!patch&&(!draft.check||draft.check==='expired'))return draft;
  return {...draft,...patch,check:draft.check?'expired':undefined,error:patch?undefined:draft.error};
}
export function checkingBatch(draft:BatchDraft):BatchDraft{
  return {...draft,check:'pending',error:undefined};
}

export function checkedBatch(current:BatchDraft,pending:BatchDraft,result:BatchPreview):BatchDraft{
  if(current!==pending||current.check!=='pending')return current;
  if(!result||typeof result.previewId!=='string'||!/^[a-f0-9]{64}$/.test(result.previewId)||
     !Number.isSafeInteger(result.affectedCount)||result.affectedCount<0||!Array.isArray(result.previews)||
     result.previews.length!==Math.min(10,result.affectedCount)||
     !result.previews.every(row=>row&&typeof row.filename==='string'&&typeof row.before==='string'&&typeof row.after==='string'))
    return {...current,check:'expired',error:'未收到有效结果，请重新预览。'};
  return {...current,check:result};
}

export function batchPayload(draft:BatchDraft,selected:string[],dryRun:boolean){
  const {action,word,replace,check}=draft;
  if(!word.trim())return;
  const preview=typeof check==='object'?check:undefined;
  if(!dryRun&&(!preview?.previewId||!preview.affectedCount))return;
  const search=action==='replace'||action==='replace_text';
  return {
    files:selected.length?selected:undefined,action:action==='remove'?'replace':action,
    ...(search||action==='remove'?{find:word,replaceWith:action==='remove'?'':replace}:{triggerWord:word}),
    dryRun,preview:dryRun?undefined:preview?.previewId,
  };
}
