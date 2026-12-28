import React from 'react';
import { FieldGrid, Group, Pairs, quiet, type Field } from './Controls.js';
import { rows, value, type Form } from './state.js';

const backbones = {
  lora:'LoRA', locon:'LoCon', loha:'LoHa', lokr:'LoKr', dora:'DoRA', oft:'OFT', boft:'BOFT', full:'Full · 全量',
};
const network: Field[] = [
  ['type','网络结构',backbones],['linearDim','线性层维度','num','低秩矩阵的秩'],['linearAlpha','线性层 Alpha'],
  ['convDim','卷积层维度'],['convAlpha','卷积层 Alpha'],['factor','分解因子'],
  ['trainMain','训练主干','bool'],['trainTextEncoder','训练文本编码器 1','bool'],['trainTextEncoder2','训练文本编码器 2','bool'],
  ['networkDropout','网络丢弃率'],['rankDropout','秩丢弃率'],['moduleDropout','模块丢弃率'],
];
const album: Field[] = [
  ['repeats','重复次数'],['weight','数据权重'],['resolution','分辨率','sizes','用逗号分隔多个边长'],
  ['captionExt','标注扩展名','text'],['captionDropout','整条标注丢弃率'],['tokenDropout','词元丢弃率'],['keepTokens','固定前缀词元数'],
  ['shuffleTokens','打乱词序','bool'],['flipAug','水平翻转','bool'],['colorAug','色彩增强','bool'],
  ['randomCrop','随机裁剪','bool'],['alphaMask','透明度蒙版','bool'],['tagFreqWeight','标签频率加权','bool'],
];

export function DataParameters({form}:{form:Form}) {
  const datasets=rows(form.sheet.config.datasets);
  return <>
    <Group title="网络结构">
      <FieldGrid form={form} base="network" fields={network}/>
      <details><summary className="cursor-pointer font-medium">层匹配、分块与冻结</summary>
        <div className="pt-4 space-y-4">
          <FieldGrid form={form} base="network" fields={[
            ['includePatterns','纳入层模式','lines'],['excludePatterns','排除层模式','lines'],
            ['blockWeights','各块缩放','json'],['blockDims','各块 Rank','json'],['blockLrMultipliers','各块学习率倍率','json'],
            ['extraArgs','网络附加参数','json'],
          ]}/>
          <Pairs form={form} path="network.freezeSchedule" title="冻结表" start={{pattern:'',unfreezeAtStep:0}}
            keys={[[ 'pattern','匹配模式','text'],['unfreezeAtStep','解冻步数','num']]}/>
        </div>
      </details>
    </Group>
    <Group title="数据与增强">
      {!datasets.length&&<p style={quiet}>未选择数据集</p>}
      {datasets.map((item,i)=><details key={i} open={i===0}>
        <summary className="cursor-pointer truncate font-medium">
          {value(item.id)||value(item.localPath)} <span className="ml-2 text-xs" style={quiet}>{item.isReg?'正则图':'主数据'}</span>
        </summary>
        <div className="pt-4"><FieldGrid form={form} fields={album} data={item}
          set={(key,v)=>form.set('datasets',datasets.map((d,n)=>n===i?{...d,[key]:v}:d))}/></div>
      </details>)}
    </Group>
    <Group title="分桶与缓存">
      <FieldGrid form={form} base="bucketing" fields={[
        ['enabled','分辨率分桶','bool'],['noUpscale','禁止放大','bool'],['minRes','最小边长'],['maxRes','最大边长'],['step','分桶步长'],
      ]}/>
      <FieldGrid form={form} base="caching" fields={[
        ['cacheLatents','缓存潜变量','bool'],['cacheLatentsToDisk','写入磁盘','bool'],['cacheTextEmbeddings','缓存文本嵌入','bool'],
        ['cacheDirOverride','缓存目录','text','目标会话中的缓存绝对路径'],
      ]}/>
    </Group>
  </>;
}
