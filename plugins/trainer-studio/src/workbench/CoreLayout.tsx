import React, { useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { ModelBinding } from './ModelBinding.js';
import { fileSize } from './modelSources.js';
import { value, type Form } from './state.js';
import { quiet } from './Controls.js';

// The grouped editor uses the same controls as the detailed tabs, with a denser desktop grid.
const styles = `
.sx-daily {container-type:inline-size;border:1px solid var(--stelaxis-border);background:var(--stelaxis-surface);border-radius:16px}
.sx-band {display:grid;grid-template-columns:142px minmax(0,1fr);align-items:center;gap:12px;padding:11px 16px}
.sx-band+.sx-band {border-top:1px solid var(--stelaxis-border)}
.sx-band h3 {font-size:13px;font-weight:600;line-height:1.5}
.sx-band small {display:block;font-size:11px;line-height:1.45;margin-top:2px;color:var(--stelaxis-text-secondary);overflow-wrap:anywhere}
.sx-fields {min-width:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,119px),1fr));gap:10px;align-items:start}
.sx-fields>[data-parameter-grid] {display:contents}
.sx-fields>div,.sx-fields>[data-parameter-grid]>div {min-width:0;position:relative}
.sx-fields :is(input,select) {height:32px;min-height:32px;font-size:13px;padding-block:4px}
.sx-fields [data-limit]:not(:focus-within) {font-size:11px}
.sx-fields div:not(:focus-within)>[data-limit="range"] {display:none}
.sx-fields [data-field-reset] {position:absolute;right:0;top:-1px;margin:0;color:var(--stelaxis-accent);font-size:11px;opacity:0}
.sx-fields div:hover>[data-field-reset],.sx-fields div:focus-within>[data-field-reset] {opacity:1;background:var(--stelaxis-surface)}
.sx-fields [data-toggle] {align-self:center;min-height:42px}
.sx-fields details {order:10;grid-column:1/-1}
.sx-optimizer {grid-column:span 2}
.sx-fields .sx-optimizer-note {order:8}
.sx-model-toggle {min-width:0;grid-column:3/-1;display:grid;grid-template-columns:minmax(98px,1fr) 1.3fr 1.3fr 1fr auto;align-items:center;gap:12px;
 text-align:left;min-height:54px;padding:7px 12px;border-radius:10px;border:1px solid var(--stelaxis-border)}
.sx-model-toggle:hover {border-color:var(--stelaxis-accent)}
.sx-model-toggle span {min-width:0;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sx-model-toggle small {margin:0 0 3px}
.sx-model-toggle[aria-expanded=true] svg {transform:rotate(180deg)}
@container (min-width:1100px) { .sx-fields {gap:14px;grid-template-columns:repeat(auto-fit,minmax(119px,1fr))} }
@container (max-width:1080px) {
 .sx-band {grid-template-columns:112px minmax(0,1fr);padding:9px 12px;gap:10px}
 .sx-fields {grid-template-columns:repeat(auto-fit,minmax(min(100%,103px),1fr));gap:8px}
}
@container (max-width:890px) {
 .sx-band {grid-template-columns:minmax(0,1fr);gap:6px;padding:12px}
 .sx-band>header {display:flex;flex-wrap:wrap;gap:8px}
 .sx-fields {grid-template-columns:repeat(auto-fit,minmax(min(100%,140px),1fr))}
 .sx-model-toggle {grid-column:1/-1}
}
@container (max-width:560px) {
 .sx-model-toggle {grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:8px}
 .sx-model-toggle svg {display:none}
}
@container (max-width:335px) { .sx-optimizer {grid-column:1/-1} }
`;

export function DailySheet({children}:{children:ReactNode}) {
  return <div className="sx-daily"><style>{styles}</style>{children}</div>;
}

export function Band({title,sub,children}:{title:string;sub?:ReactNode;children:ReactNode}){
  return <section className="sx-band" aria-label={title}>
    <header><h3>{title}</h3>{sub&&<small>{sub}</small>}</header>
    <div className="sx-fields">{children}</div>
  </section>;
}

export function ModelSummary({form}:{form:Form}) {
  const {settings:s,config}=form.sheet;
  const [expanded,expand]=useState(false);
  const id=React.useId();
  const pack=form.catalog.packs.find(p=>p.id===config.modelPackId);
  const display=(role:string,label:string)=>{
    const alias=role==='transformer'?'unet':role;
    const info=s.modelComponents?.[role]??s.modelComponents?.[alias];
    const part=s.modelSources?.[role]??s.modelSources?.[alias];
    const pending=s.evidence?undefined:s.pendingAssets?.[role]??s.pendingAssets?.[alias];
    const path=pending??info?.filename??(part?.kind==='catalog_file'?part.filename:s.assets[role]||s.assets[alias]);
    const name=path?.split(/[\\/]/).pop()||(s.evidence?'随模型包':'待选择');
    const hint=[label,pending?'待核对':info?.precision,pending?'':fileSize(info?.bytes)].filter(Boolean).join(' · ');
    return <span key={role} title={[hint,path].filter(Boolean).join(' · ')}><small>{hint}</small>{name}</span>;
  };
  return <>
    <button className="sx-model-toggle" type="button" aria-controls={id} aria-expanded={expanded}
      aria-label="选择模型包与底模" onClick={()=>expand(!expanded)}>
      <span><small>{s.evidence?'已确认 · '+s.evidence.variant:'选择模型与来源'}</small>
        {pack?.name??value(config.modelPackId,'待选择')}</span>
      {display('transformer','主干')}{display('text_encoder','文本编码器')}{display('vae','VAE')}
      <ChevronDown size={16} style={quiet}/>
    </button>
    <div hidden={!expanded} className="col-span-full" id={id}><ModelBinding form={form}/></div>
  </>;
}
