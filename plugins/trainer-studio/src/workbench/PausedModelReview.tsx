import React, { useEffect, useRef, useState } from 'react';
import { Button, Modal } from '@stelaxis/ui';
import { ModelBinding } from './ModelBinding.js';
import { quiet, red } from './Controls.js';
import { failure, post, studio, type Form, type Sheet } from './state.js';

export function PausedModelReview({form,id,disabled}:{form:Form;id:string;disabled:boolean}){
  const [draft,edit]=useState<Sheet>();
  const [error,report]=useState('');
  const [busy,setBusy]=useState(false);
  const task=useRef<AbortController|undefined>(undefined);
  useEffect(()=>()=>task.current?.abort(),[]);
  const open=()=>{
    report('');
    edit({...form.sheet,settings:{...form.sheet.settings,evidence:undefined}});
  };
  const manifestSha256=form.sheet.settings.handoff?.state?.manifestSha256;
  const source=draft?.settings;
  const evidence=source?.evidence;
  const cancel=()=>{
    task.current?.abort();
    task.current=undefined;
    setBusy(false);
    edit(undefined);
  };
  async function confirm(){
    if(!source||!evidence||!manifestSha256||disabled||task.current)return;
    const handle=new AbortController();
    task.current=handle;setBusy(true);report('');
    try{
      const response=await form.host.fetchJson<{proofId:string;sha256:string}>(
        studio+'/v3/runs/'+encodeURIComponent(id)+'/recheck-model',
        {...post({proofId:evidence.proofId,manifestSha256}),signal:handle.signal});
      if(handle.signal.aborted)return;
      if(response.proofId!==evidence.proofId||response.sha256!==evidence.sha256)throw new Error('模型核对回执不一致');
      form.options({evidence,assets:source.assets,modelSourceMode:source.modelSourceMode,
        modelSources:source.modelSources,modelComponents:source.modelComponents});
      edit(undefined);
      form.host.toast('success','续训模型凭证已更新','断点和训练参数已保留。原会话仍运行时，可回到监控页恢复。');
    }catch(e){
      if(!handle.signal.aborted)report(failure(e));
    }finally{
      if(!handle.signal.aborted){task.current=undefined;setBusy(false);}
    }
  }
  return <>
    <Button disabled={disabled||!manifestSha256} onClick={open}>重新核对底模</Button>
    {draft&&<Modal open title="重新核对续训底模" maxWidthClass="max-w-3xl" closeDisabled={busy}
      onClose={()=>{if(!busy)edit(undefined);}}>
      <div className="space-y-4">
        <p className="text-sm" style={quiet}>只更新当前暂停任务的模型凭证。底模和配套文件的摘要、权重版本及来源关系都须与原任务一致。</p>
        <ModelBinding fixedPack form={{...form,sheet:draft,disabled:busy,
          change:mutate=>edit(prev=>prev&&mutate(prev)),
          options:next=>edit(prev=>prev&&({...prev,settings:{...prev.settings,...next}})),
        }}/>
        {error&&<p role="alert" className="text-sm" style={red}>{error}</p>}
        <div className="flex items-center justify-end flex-wrap gap-2">
          {!evidence&&<span className="text-xs" style={quiet}>待核对底模和配套文件</span>}
          <Button data-stelaxis-cancel onClick={cancel}>{busy?'取消核对':'取消'}</Button>
          <Button variant="primary" disabled={!evidence||busy||disabled} onClick={()=>void confirm()}>
            {busy?'核对中…':'更新续训凭证'}
          </Button>
        </div>
      </div>
    </Modal>}
  </>;
}
