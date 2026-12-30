import React from 'react';
import { FieldGrid, Group, Pairs, quiet, type Field } from './Controls.js';
import { KeyValueEditor } from './KeyValueEditor.js';
import { get, numeric, rows, value, type Form } from './state.js';

const backbones = {
  lora:'LoRA', locon:'LoCon', loha:'LoHa', lokr:'LoKr', dora:'DoRA', oft:'OFT', boft:'BOFT', full:'Full · 全量',
};
const network: Field[] = [
  ['type','网络结构',backbones],['linearDim','线性层维度','num','低秩分解秩数'],['linearAlpha','线性层 Alpha'],
  ['convDim','卷积层维度'],['convAlpha','卷积层 Alpha'],['factor','分解因子','num','设为 -1 自动分解，或填正整数'],
  ['trainMain','训练主干','bool'],['trainTextEncoder','训练文本编码器 1','bool'],['trainTextEncoder2','训练文本编码器 2','bool'],
  ['networkDropout','网络丢弃率'],['rankDropout','秩丢弃率'],['moduleDropout','模块丢弃率'],
];
const album: Field[] = [
  ['repeats','重复次数'],['weight','数据权重'],['resolution','分辨率覆盖','sizes','留空继承全局分辨率。用逗号分隔多个边长',{optional:true}],
  ['captionExt','标注扩展名','text'],['captionDropout','整条标注丢弃率'],['tokenDropout','词元丢弃率'],['keepTokens','固定前缀词元数'],
  ['shuffleTokens','打乱词序','bool'],['flipAug','水平翻转','bool'],['colorAug','色彩增强','bool'],
  ['randomCrop','随机裁剪','bool'],['alphaMask','透明度蒙版','bool'],['tagFreqWeight','标签频率加权','bool'],
];

export function DataParameters({form}:{form:Form}) {
  const cfg=form.sheet.config;
  const datasets=rows(cfg.datasets);
  const dim=numeric(get(cfg,'network.linearDim')), alpha=numeric(get(cfg,'network.linearAlpha'));
  const ratio=get(cfg,'network.type')!=='full'&&dim&&alpha?'缩放比 α/r = '+(alpha/dim).toFixed(2):undefined;
  const pack=form.catalog.packs.find(p=>p.id===cfg.modelPackId);
  const teSaving=pack?.vram?.teOffloadSavingGb;
  const cacheSub=teSaving&&teSaving>0
    ?`预计算完成后卸载冻结的 VAE / TE，约省显存 ${teSaving.toFixed(1)} GB`
    :'预计算完成后卸载冻结的 VAE / 文本编码器';
  const cacheLatents=get(cfg,'caching.cacheLatents')===true;
  const cacheText=get(cfg,'caching.cacheTextEmbeddings')===true;
  return <>
    <Group title="网络结构" sub={ratio}>
      <FieldGrid form={form} base="network" fields={network}/>
      <details><summary className="cursor-pointer font-medium">层匹配、分块与冻结</summary>
        <div className="pt-4 space-y-4">
          <FieldGrid form={form} base="network" fields={[
            ['includePatterns','纳入层模式','lines'],['excludePatterns','排除层模式','lines'],
            ['extraArgs','网络附加参数','json'],
          ]}/>
          <KeyValueEditor form={form} path="network.blockWeights" title="各块缩放" kind="number"/>
          <KeyValueEditor form={form} path="network.blockDims" title="各块 Rank" kind="number"/>
          <KeyValueEditor form={form} path="network.blockLrMultipliers" title="各块学习率倍率" kind="number"/>
          <Pairs form={form} path="network.freezeSchedule" title="冻结表" start={{pattern:'',unfreezeAtStep:0}}
            keys={[[ 'pattern','匹配模式','text'],['unfreezeAtStep','解冻步数','num']]}/>
        </div>
      </details>
    </Group>
    <Group title="数据与增强">
      {form.mode==='engine'&&<FieldGrid form={form} fields={[
        ['validationDataset','验证集',Object.fromEntries([['','未启用验证集'],...datasets.filter(item=>item.id&&!item.isReg)
          .map(item=>[value(item.id),value(item.id)])]),'验证集不参与训练，每 25 步及结束时计算验证损失'],
        ['diffusion.regLossWeight','正则图损失权重','num','仅对正则图生效',{min:0}],
      ]}/>}
      {!datasets.length&&<p style={quiet}>未选择数据集</p>}
      {datasets.map((item,i)=>{
        const notes=[
          cacheLatents&&(item.randomCrop===true||item.colorAug===true)?'已开启随机裁剪或色彩增强，潜变量缓存会对变化样本每次重新编码':'',
          cacheText&&(item.shuffleTokens===true||(numeric(item.captionDropout)??0)>0||(numeric(item.tokenDropout)??0)>0)
            ?'标注内容随训练变化，文本嵌入缓存会对变化样本每次重新编码':'',
        ].filter(Boolean);
        return <details key={i} open={i===0}>
          <summary className="cursor-pointer truncate font-medium">
            {value(item.id)||value(item.localPath)} <span className="ml-2 text-xs" style={quiet}>{item.isReg?'正则图':item.id&&item.id===cfg.validationDataset?'验证集':'主数据'}</span>
          </summary>
          <div className="pt-4 space-y-2">
            <FieldGrid form={form} fields={album} data={item}
              set={(key,v)=>form.set('datasets',datasets.map((d,n)=>{
                if(n!==i)return d;
                if(v===undefined){const copy={...d};delete copy[key];return copy;}
                return {...d,[key]:v};
              }))}/>
            {notes.map((note,idx)=><p key={idx} className="text-xs" style={quiet}>{note}</p>)}
          </div>
        </details>;
      })}
    </Group>
    <Group title="分桶与缓存" sub={cacheSub}>
      <FieldGrid form={form} base="bucketing" fields={[
        ['enabled','分辨率分桶','bool'],['noUpscale','禁止放大','bool'],['minRes','最小边长'],['maxRes','最大边长'],['step','分桶步长'],
      ]}/>
      <FieldGrid form={form} base="caching" fields={[
        ['cacheLatents','缓存潜变量','bool'],['cacheLatentsToDisk','潜变量写入磁盘','bool'],['cacheTextEmbeddings','缓存文本嵌入','bool'],
        ['cacheTextEmbeddingsToDisk','文本嵌入写入磁盘','bool'],
        ['ramCacheMb','内存缓存上限（MiB）','num','填 0 关闭内存缓存',{min:0,max:65536,integer:true}],
        ['cacheDirOverride','缓存目录','text','目标会话中的缓存绝对路径'],
      ]}/>
    </Group>
  </>;
}
