import React, { useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Select, StatusDot, Tabs } from '@stelaxis/ui';
import { FileCode, FolderOpen, ShieldCheck } from 'lucide-react';
import { modelLabel, modelReason as reason, versionNotice, packVersions } from '../v3/modelVersions.js';
import { fileSize } from './modelSources.js';
import { manifestModelRole } from '../v3/modelRoles.js';
import { CloudModelBinding } from './CloudModelBinding.js';
import { Area, Group, border, grid, quiet, red } from './Controls.js';
import { engine, engineId, failure, locked, post, rows, studio, value, type Form } from './state.js';

interface Report {
  inspectionId:string|null;
  report:{ artifactSha256?:string; variant:string; family:string; train_gate:string; artifact_kind:string;
    missing_components:string[]; reason_codes:string[]; structural_constraints:string[];
    evidence:{ layers:number|null; weight_files:number; indexed_shards:number; tensor_count:number; layout_variant:string } };
}
const roleNames:Record<string,string>={ transformer:'主干权重', unet:'主干权重', repo:'完整模型目录',vae:'VAE',
  text_encoder:'文本编码器',text_encoder_2:'第二文本编码器',auxiliary:'辅助组件',tokenizer:'分词器',t5_tokenizer:'T5 分词器',text_conditioner:'文本条件适配器',
  llm_adapter:'文本适配器',scheduler:'调度器' };
const compact = (paths:Record<string,string>)=>Object.fromEntries(Object.entries(paths).filter(([,p])=>!!p.trim()));
export function ModelBinding({form,fixedPack=false}:{form:Form;fixedPack?:boolean}){
  const {host,catalog,disabled,sheet:{config,settings}}=form;
  const id=value(config.modelPackId);
  const entry=catalog.packs.find(p=>p.id===id);
  const family=entry?.family??id;
  const sourceMode=settings.modelSourceMode??'local';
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
  const [change,confirmChange]=useState<{id?:string;parts:boolean;mode?:'local'|'cloud'}>();
  const [summary,setSummary]=useState<Report['report']['evidence']&{precision?:string}>();
  const [scan,setScan]=useState<{files:{path:string;relative:string;precision?:string;bytes:number}[];truncated:boolean}>();
  const [scanning,scanBusy]=useState(false);
  const switchSource=(next:{id?:string;parts:boolean;mode?:'local'|'cloud'})=>{
    split(next.parts);describe('');kind('original');setSummary(undefined);setScan(undefined);confirmChange(undefined);
    form.change(s=>{
      if(locked(s.config))return s;
      return {config:{...s.config,modelOverridePath:'',assets:[],...(next.id?{modelPackId:next.id,packOptions:{}}:{})},
        // The imported names are a checklist, never a binding or trust decision.
        settings:{...s.settings,assets:{},evidence:undefined,favorite:undefined,
          modelSourceMode:next.mode??s.settings.modelSourceMode,modelSources:undefined,modelComponents:undefined}};
    });
  };
  const requestChange=(next:{id?:string;parts:boolean;mode?:'local'|'cloud'})=>{
    if(disabled||busy)return;
    if(settings.evidence||settings.favorite||Object.keys(settings.modelSources??{}).length||Object.values(settings.assets).some(Boolean)||config.modelOverridePath||rows(config.assets).length)confirmChange(next);
    else switchSource(next);
  };
  const abort=useRef<AbortController|undefined>(undefined);
  const overrides=Object.fromEntries(rows(config.assets).map(x=>[value(x.role),value(x.path)]));
  const conditioner=overrides.llm_adapter||settings.assets.llm_adapter?'llm_adapter':'text_conditioner';
  const declaredRoles = new Set(entry?.assets.map(manifestModelRole)??[]);
  const roles=['vae','text_encoder','tokenizer','scheduler',
    ...(['t5_tokenizer',conditioner].filter(role=>family==='anima'||
      declaredRoles.has(role==='llm_adapter'?'text_conditioner':role)||!!settings.assets[role])),
    ...(['text_encoder_2','auxiliary'].filter(role=>declaredRoles.has(role)||!!settings.assets[role]))];
  const leading=separate?(overrides.unet||settings.assets.unet?'unet':'transformer'):'repo';
  const paths:Record<string,string>={...settings.assets,...overrides};
  if(value(config.modelOverridePath)) paths[leading]=value(config.modelOverridePath);
  const files=compact(Object.fromEntries([leading,...roles].map(k=>[k,paths[k]??''])));
  const signature=JSON.stringify([id,files,sourceMode]);
  const caution=versionNotice(family,variant);
  useEffect(()=>{
    report(undefined);explain('');busyState(false);version('');
    describe(settings.evidence?.source??'');kind(settings.evidence?.derivative??'original');
    return ()=>abort.current?.abort();
  },[signature]);
  const familyVersions=packVersions(entry,family);
  const detectedPrecision=scan?.files.find(item=>item.path===files[leading])?.precision;
  const evidenceText=(ev:Report['report']['evidence'],prec?:string)=>[
    ev.weight_files+' 份权重',ev.indexed_shards+' 个索引分片',ev.tensor_count+' 个张量',
    ev.layers?ev.layers+' 层':'',ev.layout_variant&&ev.layout_variant!=='unknown'?ev.layout_variant:'',prec??'',
  ].filter(Boolean).join(' · ');
  const setFile=(role:string,path:string)=>{
    if(disabled||busy)return;
    setSummary(undefined);
    form.change(s=>{
      if(locked(s.config))return s;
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
  const scanFolder=async()=>{
    if(disabled||busy||scanning)return;
    scanBusy(true);explain('');
    try{
      const path=await host.pickDirectory('选择本机模型目录');
      if(path)setScan(await host.fetchJson<NonNullable<typeof scan>>(studio+'/v3/scan-model-folder',post({path})));
    }catch(e){explain(failure(e));}finally{scanBusy(false);}
  };
  const field=(role:string)=><Area key={role} title={roleNames[role]!}>
    <div className="flex items-center gap-1">
      <Input disabled={disabled||busy} aria-label={roleNames[role]} placeholder="本机路径" value={paths[role]??''}
        onChange={e=>setFile(role,e.target.value)}/>
      <Button disabled={disabled||busy} title={'浏览目录 · '+roleNames[role]} aria-label={'浏览目录 · '+roleNames[role]} onClick={()=>void browse(role,true)}><FolderOpen size={15}/></Button>
      {['transformer','unet','vae','text_encoder','text_encoder_2','auxiliary','scheduler'].includes(role)&&<Button disabled={disabled||busy} title={'浏览文件 · '+roleNames[role]} aria-label={'浏览文件 · '+roleNames[role]}
        onClick={()=>void browse(role,false)}><FileCode size={15}/></Button>}
    </div>
    {role!=='repo'&&!!scan?.files.length&&<Select aria-label={'已扫描·'+(roleNames[role]??role)}
      value={scan.files.some(item=>item.path===paths[role])?paths[role]:''} disabled={disabled||busy}
      onChange={e=>{if(e.target.value)setFile(role,e.target.value);}}>
      <option value="">选择已扫描文件</option>
      {scan.files.map(item=><option key={item.path} value={item.path}>{item.relative} · {fileSize(item.bytes)}{item.precision?' · '+item.precision:''}</option>)}
    </Select>}
  </Area>;
  const verify=async(confirm=false)=>{
    if(disabled||busy)return;
    const handle=new AbortController();abort.current=handle;
    busyState(true);explain('');
    try{
      if(!confirm){
        const next=await host.fetchJson<Report>(engine+'/models/inspect',{...post({modelPackId:id,assets:files}),signal:handle.signal});
        if(handle.signal.aborted)return;
        report(next);
        version(Object.hasOwn(familyVersions,next.report.variant)?next.report.variant:Object.keys(familyVersions).length===1?Object.keys(familyVersions)[0]!:'');
        form.options({evidence:undefined});
      }else if(inspection?.inspectionId&&inspection.report.artifactSha256){
        const sha256=inspection.report.artifactSha256;
        const receipt=await host.fetchJson<{proofId:string}>(engine+'/models/confirm',{...post({
          inspectionId:inspection.inspectionId,artifactSha256:sha256,accepted:true,source:source.trim(),variant,derivative,
        }),signal:handle.signal});
        if(handle.signal.aborted)return;
        const pendingAssets={...settings.pendingAssets};
        for(const [role,name] of Object.entries(pendingAssets)){
          const match=(files[role]??(role==='transformer'?files.unet:''))?.split(/[\\/]/u).at(-1);
          if(match?.toLocaleLowerCase()===name.toLocaleLowerCase())delete pendingAssets[role];
        }
        form.options({assets:files,pendingAssets,evidence:{proofId:receipt.proofId,modelPackId:id,sha256,source:source.trim(),variant,derivative}});
        setSummary({...inspection.report.evidence,precision:detectedPrecision});report(undefined);
      }
    }catch(e){if(!handle.signal.aborted)explain(failure(e));}
    finally{if(!handle.signal.aborted)busyState(false);}
  };
  const evidence=settings.evidence;
  return <Group title="模型包与底模" action={<Button variant="ghost" size="sm" onClick={()=>host.navigate('/p/'+engineId)}>管理模型包</Button>}>
    <div className={grid}>
      <Area title="模型包">
        <Select aria-label="模型包" value={id} disabled={fixedPack||disabled||busy} onChange={e=>{
          requestChange({id:e.target.value,parts:false});
        }}>
          {!entry&&<option value={id}>未安装 · {id}</option>}
          {catalog.packs.map(p=><option key={p.id} value={p.id}>{p.name} · {p.version}</option>)}
        </Select>
      </Area>
      <fieldset disabled={disabled||busy} className={'flex items-end'+(disabled||busy?' opacity-60':'')}><Tabs value={sourceMode}
        options={[{value:'local',label:'本机文件'},{value:'cloud',label:'云端来源'}]} onChange={next=>{
          if(next!==sourceMode&&(next==='local'||next==='cloud'))requestChange({parts:false,mode:next});
        }}/></fieldset>
      {sourceMode==='local'&&<fieldset disabled={disabled||busy} className={'flex items-end'+(disabled||busy?' opacity-60':'')}><Tabs value={separate?'parts':'repo'} options={[
        {value:'repo',label:'完整目录'},{value:'parts',label:'分组件'}]}
        onChange={v=>{if(v!==(separate?'parts':'repo'))requestChange({parts:v==='parts'});}}/></fieldset>}
    </div>
    {sourceMode==='local'&&settings.favorite&&<div className="p-3 border rounded-xl flex gap-2 items-center flex-wrap" style={border}>
      <span className="flex-1 min-w-0 break-all">收藏 · {settings.favorite.name} · {settings.favorite.revision}
        {settings.favorite.filename?' / '+settings.favorite.filename:''}</span>
      <Button size="sm" disabled={fixedPack||disabled||busy} onClick={()=>form.options({favorite:undefined})}>清除选择</Button>
      <p className="w-full text-xs" style={quiet}>请核对本机底模和配套文件。收藏中的单文件仅在摘要匹配时用于传输。</p>
    </div>}
    {!!Object.keys(settings.pendingAssets??{}).length&&<div className="space-y-1 text-xs break-all" style={quiet}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>粘贴导入的待绑定文件</strong>
        <Button size="sm" variant="ghost" disabled={fixedPack||disabled||busy}
          onClick={()=>form.options({pendingAssets:undefined})}>清除文件提示</Button>
      </div>
      <p>这些文件名仅供对照。请核对模型包和来源，选择实际文件。</p>
      {Object.entries(settings.pendingAssets??{}).map(([role,name])=><p key={role}>{roleNames[role]??role} · {name}</p>)}
    </div>}
    {sourceMode==='cloud'&&entry&&<CloudModelBinding key={entry.id} form={form} pack={entry}/>}
    {sourceMode==='local'&&<>
    {field(leading)}
    {separate&&<>
      <div className="flex flex-wrap gap-2 text-xs items-center">
        <Button size="sm" disabled={disabled||busy||scanning} onClick={()=>void scanFolder()}>{scanning?'扫描中…':'扫描本机目录'}</Button>
        {scan&&<span style={quiet}>{scan.files.length} 个候选文件{scan.truncated?' · 超出扫描范围的文件未列出':''}</span>}
      </div>
      <div className={grid}>{roles.map(field)}</div>
      <p className="text-xs" style={quiet}>{family==='moss_image'?'MOSS 可使用原始 FLUX.2 VAE 文件。选择单文件文本编码器时，同目录须有对应的 config.json。':'VAE 与文本编码器需选择包含权重及 config.json 的目录。'}调度器可选择目录或 scheduler_config.json。</p>
    </>}
    <div className="flex flex-wrap items-center gap-3">
      <Button disabled={disabled||!files[leading]||busy||!entry} onClick={()=>void verify()}><ShieldCheck size={15}/>{busy?'核对中…':'检查文件'}</Button>
      {busy&&<Button variant="ghost" onClick={()=>{abort.current?.abort();busyState(false);}}>取消</Button>}
      {evidence&&<div className="text-xs flex gap-2 items-center min-w-0" style={quiet}>
        <StatusDot tone="active" label="来源已确认"/><span className="truncate">{evidence.source} · {modelLabel(family,evidence.variant,evidence.derivative,entry)}</span>
        <code data-stelaxis-copy={evidence.sha256} role="button" tabIndex={0} aria-label="复制文件摘要" title={evidence.sha256}>{evidence.sha256.slice(0,12)}</code>
      </div>}
    </div>
    {summary&&evidence&&<p className="text-xs" style={quiet}>{evidenceText(summary,summary.precision)}</p>}
    {problem&&<p role="alert" style={red}>{problem}</p>}
    {inspection&&<div className="rounded-xl border p-4 space-y-3 text-xs" style={border}>
      <p>{evidenceText(inspection.report.evidence,detectedPrecision)}</p>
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
      {(!variant||source.trim().length<3)&&<p style={quiet}>{[
        !variant?'待选权重版本':'',source.trim().length<3?'待填写来源说明（至少 3 字）':'',
      ].filter(Boolean).join(' · ')}</p>}
      <Button disabled={disabled||busy||!variant||source.trim().length<3} onClick={()=>void verify(true)}>确认版本与来源</Button></>:
        <p style={red}>当前文件未通过训练资格检查</p>}
    </div>}
    </>}
    <Modal dangerous open={!!change} title="更换模型来源？" onClose={()=>confirmChange(undefined)}>
      <p>继续会清空当前已填的来源、收藏和检查凭证。</p>
      <div className="mt-4 flex justify-end gap-2"><Button data-stelaxis-cancel onClick={()=>confirmChange(undefined)}>取消</Button>
        <Button variant="danger" onClick={()=>{if(change)switchSource(change);}}>更换来源</Button></div>
    </Modal>
  </Group>;
}
