import React, { useEffect, useRef, useState } from 'react';
import { Button, Input, Select, StatusDot, Tabs } from '@stelaxis/ui';
import { FileCode, FolderOpen, ShieldCheck } from 'lucide-react';
import { modelLabel, modelReason as reason, versionNotice, versions } from '../v3/modelVersions.js';
import { Area, Group, border, grid, quiet, red } from './Controls.js';
import { engine, engineId, failure, post, rows, value, type Form } from './state.js';

interface Report {
  inspectionId:string|null;
  report:{ artifactSha256?:string; variant:string; family:string; train_gate:string; artifact_kind:string;
    missing_components:string[]; reason_codes:string[]; structural_constraints:string[];
    evidence:{ layers:number|null; weight_files:number; indexed_shards:number; tensor_count:number; layout_variant:string } };
}
const roleNames:Record<string,string>={ transformer:'主干权重', unet:'主干权重', repo:'完整模型目录',vae:'VAE',
  text_encoder:'文本编码器',tokenizer:'分词器',t5_tokenizer:'T5 分词器',text_conditioner:'文本条件适配器',tokenizer_chat_template:'分词器对话模板',
  llm_adapter:'文本适配器',scheduler:'调度器' };
const compact = (paths:Record<string,string>)=>Object.fromEntries(Object.entries(paths).filter(([,p])=>!!p.trim()));
export function ModelBinding({form}:{form:Form}){
  const {host,catalog,disabled,sheet:{config,settings}}=form;
  const id=value(config.modelPackId);
  const entry=catalog.packs.find(p=>p.id===id);
  const family=entry?.family??id;
  const hasBackbone=Object.entries(settings.assets).some(([role,p])=>role!=='repo'&&!!p)||
    rows(config.assets).some(asset=>!!value(asset.path));
  const [separate,split]=useState(hasBackbone);
  useEffect(()=>{
    if(hasBackbone) split(true);
    else if(settings.assets.repo||config.modelOverridePath) split(false);
  },[hasBackbone,settings.assets.repo,config.modelOverridePath]);
  const [inspection,report]=useState<Report>();
  const [problem,explain]=useState('');
  const [source,describe]=useState(settings.evidence?.source??'');
  const [variant,version]=useState('');
  const [derivative,kind]=useState('original');
  const [busy,busyState]=useState(false);
  const abort=useRef<AbortController|undefined>(undefined);
  const overrides=Object.fromEntries(rows(config.assets).map(x=>[value(x.role),value(x.path)]));
  const conditioner=overrides.llm_adapter||settings.assets.llm_adapter?'llm_adapter':'text_conditioner';
  const roles=['vae','text_encoder','tokenizer','scheduler',...(family==='anima'?['t5_tokenizer',conditioner]:[])];
  const leading=separate?(overrides.unet||settings.assets.unet?'unet':'transformer'):'repo';
  const paths:Record<string,string>={...settings.assets,...overrides};
  if(value(config.modelOverridePath)) paths[leading]=value(config.modelOverridePath);
  const files=compact(Object.fromEntries([leading,...roles].map(k=>[k,paths[k]??''])));
  const signature=JSON.stringify([id,files]);
  const caution=versionNotice(family,variant);
  useEffect(()=>{
    report(undefined);explain('');busyState(false);version('');
    describe(settings.evidence?.source??'');kind(settings.evidence?.derivative??'original');
    return ()=>abort.current?.abort();
  },[signature]);
  const familyVersions=versions[family]??{};
  const setFile=(role:string,path:string)=>{
    form.change(s=>{
      const assets={...s.settings.assets,[role]:path};
      const kept=rows(s.config.assets).filter(x=>x.role!==role);
      if(separate&&path.trim())kept.push({role,path,sourceType:'local_path'});
      return { config:{...s.config,assets:kept,...(role===leading?{modelOverridePath:separate?'':path}:{})},
        settings:{...s.settings,assets,evidence:undefined} };
    });
  };
  async function browse(key:string,directory:boolean){
    try{
      const path=directory?await host.pickDirectory('选择'+roleNames[key]):await host.pickFile(key==='scheduler'?
        {title:'选择调度器配置',extensions:['json']}:{title:'选择权重或分片索引',extensions:['safetensors','json']});
      if(path)setFile(key,path);
    }catch(e){explain(failure(e));}
  }
  const field=(role:string)=><Area key={role} title={roleNames[role]!}>
    <div className="flex items-center gap-1">
      <Input disabled={disabled||busy} aria-label={roleNames[role]} placeholder="本机路径" value={paths[role]??''}
        onChange={e=>setFile(role,e.target.value)}/>
      <Button disabled={disabled||busy} aria-label={'浏览目录 · '+roleNames[role]} onClick={()=>void browse(role,true)}><FolderOpen size={15}/></Button>
      {['transformer','unet','scheduler'].includes(role)&&<Button disabled={disabled||busy} aria-label={'浏览文件 · '+roleNames[role]}
        onClick={()=>void browse(role,false)}><FileCode size={15}/></Button>}
    </div>
  </Area>;
  const verify=async(confirm=false)=>{
    if(busy)return;
    const handle=new AbortController();abort.current=handle;
    busyState(true);explain('');
    try{
      if(!confirm){
        const next=await host.fetchJson<Report>(engine+'/models/inspect',{...post({modelPackId:id,assets:files}),signal:handle.signal});
        if(handle.signal.aborted)return;
        report(next);
        version(familyVersions[next.report.variant]?next.report.variant:(family==='krea2'?'raw':''));
        form.options({evidence:undefined});
      }else if(inspection?.inspectionId&&inspection.report.artifactSha256){
        const sha256=inspection.report.artifactSha256;
        const receipt=await host.fetchJson<{proofId:string}>(engine+'/models/confirm',{...post({
          inspectionId:inspection.inspectionId,artifactSha256:sha256,accepted:true,source:source.trim(),variant,derivative,
        }),signal:handle.signal});
        if(handle.signal.aborted)return;
        form.options({assets:files,evidence:{proofId:receipt.proofId,modelPackId:id,sha256,source:source.trim(),variant,derivative}});
        report(undefined);
      }
    }catch(e){if(!handle.signal.aborted)explain(failure(e));}
    finally{if(!handle.signal.aborted)busyState(false);}
  };
  const evidence=settings.evidence;
  return <Group title="模型包与底模" action={<Button variant="ghost" size="sm" onClick={()=>host.navigate('/p/'+engineId)}>管理模型包</Button>}>
    <div className={grid}>
      <Area title="模型包">
        <Select aria-label="模型包" value={id} disabled={disabled||busy} onChange={e=>{
          const selected=e.target.value;
          split(false);describe('');kind('original');
          form.change(s=>({config:{...s.config,modelPackId:selected,modelOverridePath:'',assets:[],packOptions:{}},
            settings:{...s.settings,evidence:undefined,assets:{}}}));
        }}>
          {!entry&&<option value={id}>未安装 · {id}</option>}
          {catalog.packs.map(p=><option key={p.id} value={p.id}>{p.name} · {p.version}</option>)}
        </Select>
      </Area>
      <div className="flex items-end"><Tabs value={separate?'parts':'repo'} options={[
        {value:'repo',label:'完整目录'},{value:'parts',label:'分组件'}]}
        onChange={v=>{if(disabled||busy||v===(separate?'parts':'repo'))return;split(v==='parts');
          form.change(s=>({config:{...s.config,modelOverridePath:'',assets:[]},settings:{...s.settings,assets:{},evidence:undefined}}));}}/></div>
    </div>
    {settings.favorite&&<div className="p-3 border rounded-xl flex gap-2 items-center flex-wrap" style={border}>
      <span className="flex-1 min-w-0 break-all">收藏 · {settings.favorite.name} · {settings.favorite.revision}
        {settings.favorite.filename?' / '+settings.favorite.filename:''}</span>
      <Button size="sm" disabled={busy} onClick={()=>form.options({favorite:undefined})}>清除选择</Button>
      <p className="w-full text-xs" style={quiet}>请核对本机底模和配套文件。收藏中的单文件仅在摘要匹配时用于传输。</p>
    </div>}
    {field(leading)}
    {separate&&<><div className={grid}>{roles.map(field)}</div>
      <p className="text-xs" style={quiet}>VAE 与文本编码器需选择包含权重及 config.json 的目录。调度器可选择目录或 scheduler_config.json。</p>
    </>}
    <div className="flex flex-wrap items-center gap-3">
      <Button disabled={!files[leading]||busy||!entry} onClick={()=>void verify()}><ShieldCheck size={15}/>{busy?'核对中…':'检查文件'}</Button>
      {busy&&<Button variant="ghost" onClick={()=>{abort.current?.abort();busyState(false);}}>取消</Button>}
      {evidence&&<div className="text-xs flex gap-2 items-center min-w-0" style={quiet}>
        <StatusDot tone="active" label="来源已确认"/><span className="truncate">{evidence.source} · {modelLabel(family,evidence.variant,evidence.derivative)}</span>
        <code data-stelaxis-copy={evidence.sha256} role="button" tabIndex={0} aria-label="复制文件摘要" title={evidence.sha256}>{evidence.sha256.slice(0,12)}</code>
      </div>}
    </div>
    {problem&&<p role="alert" style={red}>{problem}</p>}
    {inspection&&<div className="rounded-xl border p-4 space-y-3 text-xs" style={border}>
      <p>{inspection.report.evidence.weight_files} 份权重 · {inspection.report.evidence.indexed_shards} 个索引分片 · {inspection.report.evidence.tensor_count} 个张量</p>
      {inspection.report.artifactSha256&&<code data-stelaxis-copy={inspection.report.artifactSha256} role="button" tabIndex={0} aria-label="复制文件摘要" className="block break-all">SHA-256 {inspection.report.artifactSha256}</code>}
      {!!inspection.report.missing_components.length&&<p>缺少 {inspection.report.missing_components.map(k=>roleNames[k]??k).join('、')}</p>}
      {!!inspection.report.reason_codes.length&&<p style={quiet}>{[...new Set(inspection.report.reason_codes.map(reason))].join(' · ')}</p>}
      {inspection.inspectionId?<><div className={grid}>
        <Area title="权重版本"><Select aria-label="权重版本" value={variant} onChange={e=>version(e.target.value)}>
          <option value="">请选择</option>{Object.entries(familyVersions).map(([k,v])=><option key={k} value={k}>{v}</option>)}
        </Select></Area>
        <Area title="来源关系"><Select aria-label="来源关系" value={derivative} onChange={e=>kind(e.target.value)}>
          <option value="original">原版</option><option value="finetune">同架构特调</option><option value="merge">同架构合并</option></Select></Area>
      </div>
      {caution&&<p>{caution.fact}</p>}
      <Input aria-label="来源说明" placeholder="发布者与模型版本，或不含密钥的来源链接" value={source} onChange={e=>describe(e.target.value)}/>
      <Button disabled={busy||!variant||source.trim().length<3} onClick={()=>void verify(true)}>确认版本与来源</Button></>:
        <p style={red}>当前文件未通过训练资格检查</p>}
    </div>}
  </Group>;
}
