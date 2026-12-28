import React, {useState} from 'react';
import { Button, Modal } from '@stelaxis/ui';
import { Group, keyStyle, quiet, red } from './Controls.js';
import { obj, value, type Data } from './state.js';
import type { Preflight } from './usePreflight.js';

export function executionText(config:Data) {
  const script=obj(config.scriptMode);
  const env=Object.fromEntries(Object.entries(obj(script.env)).map(([name,v])=>[
    name,/(token|passw|cookie|auth|secret|key|credential)/i.test(name)?'••••••':v,
  ]));
  const optimizer=obj(config.optimizer);
  return JSON.stringify({
    ...(config.mode==='script'?{scriptMode:{...script,env},extraArgs:config.extraArgs}:{}),
    ...(value(optimizer.type).includes('.')?{optimizer}:{}),
    postExportCommand:obj(config.saving).postExportCommand||undefined,
    hooks:config.hooks,
  },null,2);
}
export function ScriptReview({gate}:{gate:Preflight}){
  const [open,show]=useState(false);
  const review=gate.result?.validation?.executionReview;
  const config=gate.result?.validation?.config;
  if(!review||!config)return null;
  return <Group title="可执行内容" action={<Button onClick={()=>show(true)}>查看并核对</Button>}>
    <p className="text-xs" style={quiet}>以下内容将在目标会话中执行，变更配置后需要重新确认。</p>
    <code className="break-all">{review.stages.join(' · ')}</code>
    <Modal open={open} title="确认运行内容" onClose={()=>show(false)} dangerous closeDisabled={gate.busy}
      maxWidthClass="max-w-2xl">
      <div className="space-y-4">
        <p className="text-sm">仅确认当前配置。脚本可以读取或写入目标会话中的文件。</p>
        <pre className={keyStyle+' whitespace-pre-wrap overflow-y-auto max-h-[42vh] break-all p-4 rounded-xl'}
          style={{background:'var(--stelaxis-surface)'}}>{executionText(config)}</pre>
        <code data-stelaxis-copy={review.sha256} role="button" tabIndex={0} aria-label="复制脚本摘要" className="text-xs block break-all">SHA-256 {review.sha256}</code>
        {gate.error&&<p style={red}>{gate.error}</p>}
        <div className="flex justify-end gap-2"><Button disabled={gate.busy} data-stelaxis-cancel onClick={()=>show(false)}>取消</Button>
          <Button variant="primary" disabled={gate.busy} onClick={()=>void gate.authorize()}>确认本次内容</Button></div>
      </div>
    </Modal>
  </Group>;
}
