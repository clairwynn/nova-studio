import React from 'react';
import { samplerOptions } from '../trainFields.js';
import { KeyValueEditor } from './KeyValueEditor.js';
import { FieldGrid, Group } from './Controls.js';
import type { Form } from './state.js';

export function Saving({form}:{form:Form}){
  return <>
    <Group title="定时采样">
      <FieldGrid form={form} base="sampling" fields={[
        ['enabled','开启采样','bool'],['intervalUnit','间隔单位',{steps:'步',epochs:'轮'}],
        ['every','间隔'],['sampler','采样器',samplerOptions],['steps','采样步数'],['guidanceScale','引导强度'],
        ['width','宽度'],['height','高度'],['seed','采样种子','nullable'],['walkSeed','逐条变更种子','bool'],
        ['useEma','使用 EMA 权重','bool'],['prompts','正向提示词','lines'],['negativePrompt','负向提示词','multiline'],
      ]}/>
    </Group>
    <Group title="权重与状态">
      <FieldGrid form={form} base="saving" fields={[
        ['saveEverySteps','步数间隔','num','每隔 N 步保存一次权重，0 表示关闭'],['saveEveryEpochs','轮数间隔'],
        ['maxSavesToKeep','滚动保留上限','num','仅清理已完成回传且不受引用的旧定时副本'],
        ['saveState','定期保存完整状态','bool'],['saveStateOnEnd','结束时保存完整状态','bool'],
        ['ema.enabled','开启 EMA','bool'],['ema.decay','EMA 衰减率'],
      ]}/>
    </Group>
    <Group title="导出">
      <FieldGrid form={form} base="saving" fields={[
        ['embedTagFrequency','嵌入标签频率','bool'],['postExportCommand','导出后执行命令','text'],
      ]}/>
      <KeyValueEditor form={form} path="saving.metadata" title="Safetensors 元数据" kind="text"/>
    </Group>
  </>;
}
