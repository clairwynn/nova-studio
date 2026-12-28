import React, { useMemo } from 'react';
import type { ModelProfile, ModelProfileDtype, PluginClientHost, TrainingRecipe } from '@stelaxis/plugin-sdk';
import { InfoTooltip, Input, InspectorDrawer, PathPickerInput, SchemaForm, Select, Switch, Textarea } from '@stelaxis/ui';
import { MANAGED_ADVANCED_FIELD_KEYS, type WizardFormState } from './wizardTypes.js';

export interface AdvancedParamsDrawerProps {
  open: boolean;
  onClose: () => void;
  host: PluginClientHost;
  profile: ModelProfile | null;
  recipe: TrainingRecipe | null;
  state: WizardFormState;
  onUpdateField: <K extends keyof WizardFormState>(key: K, value: WizardFormState[K], markDirty?: boolean) => void;
  onUpdateExtraField: (key: string, value: unknown) => void;
}

const DEFAULT_OPTIMIZERS = [
  { value: 'adamw8bit', label: 'AdamW 8-bit' },
  { value: 'prodigy', label: 'Prodigy' },
  { value: 'adamw', label: 'AdamW' },
  { value: 'adafactor', label: 'Adafactor' },
];

const SCHEDULER_OPTIONS = [
  { value: 'constant', label: 'Constant' },
  { value: 'cosine', label: 'Cosine' },
  { value: 'linear', label: 'Linear' },
  { value: 'constant_with_warmup', label: 'Warmup Constant' },
];

const DTYPE_OPTIONS: { value: ModelProfileDtype; label: string }[] = [
  { value: 'bf16', label: 'bf16' },
  { value: 'fp16', label: 'fp16' },
  { value: 'fp32', label: 'fp32' },
];

const DIVIDER = { borderTop: '1px solid var(--stelaxis-border)' };

const FieldHead: React.FC<{ id?: string; label: string; tip: string }> = ({ id, label, tip }) => (
  <div className="flex items-center gap-1">
    {id ? <label htmlFor={id} className="text-xs font-medium">{label}</label> : <span className="text-xs font-medium">{label}</span>}
    <InfoTooltip content={tip} label={`${label}说明`} />
  </div>
);

export const AdvancedParamsDrawer: React.FC<AdvancedParamsDrawerProps> = ({
  open, onClose, host, profile, recipe, state, onUpdateField, onUpdateExtraField,
}) => {
  const quantizeOptions = useMemo(() => {
    const raw = profile ? (profile.capabilities.supportsQuantize ? profile.capabilities.quantizeModes : ['none']) : ['qfloat8', 'fp8', 'none'];
    const list = raw.length ? [...raw] : ['none'];
    if (state.quantizeMode && !list.includes(state.quantizeMode)) list.push(state.quantizeMode);
    return list;
  }, [profile, state.quantizeMode]);

  const optimizerOptions = useMemo(() => {
    const map = new Map(DEFAULT_OPTIMIZERS.map((o) => [o.value, o.label]));
    for (const o of profile?.advancedFields.find((f) => f.key === 'optimizer')?.options ?? []) map.set(o.value, o.label);
    if (state.optimizer && !map.has(state.optimizer)) map.set(state.optimizer, state.optimizer);
    return Array.from(map.entries()).map(([value, label]) => ({ value, label }));
  }, [profile, state.optimizer]);

  const extraFields = useMemo(
    () => (profile?.advancedFields ?? recipe?.advancedFields ?? []).filter((f) => !MANAGED_ADVANCED_FIELD_KEYS.has(f.key)),
    [profile, recipe],
  );

  const primaryRepo = profile?.assets[0]?.repoOrUrl || '';
  const supportsQuantize = profile ? profile.capabilities.supportsQuantize !== false : true;
  const supportsTeCache = profile ? profile.capabilities.supportsTeCache !== false : true;
  const supportsGc = profile ? profile.capabilities.supportsGradientCheckpointing !== false : true;
  const supportsMidSample = profile ? profile.capabilities.supportsMidSampling !== false : true;
  const supportsResume = profile ? profile.capabilities.supportsResume !== false : true;
  const seedInvalid =
    state.seed !== null && (!Number.isInteger(state.seed) || state.seed < 0 || state.seed > 2_147_483_647);

  return (
    <InspectorDrawer open={open} title="高级参数" subtitle={profile?.name || recipe?.name} onClose={onClose}>
      <section className="space-y-3" data-testid="drawer-group-core">
        <div className="text-xs font-semibold">训练核心</div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1">
            <FieldHead id="adv-batch-size" label="Batch Size" tip="单步并行处理的图片数，增大会显著增加显存" />
            <Input
              id="adv-batch-size" type="number" min={1} className="tabular-nums" value={state.batchSize}
              onChange={(e) => { const n = Math.round(Number(e.target.value)); if (Number.isFinite(n) && n >= 1) onUpdateField('batchSize', n, true); }}
            />
          </div>
          <div className="space-y-1">
            <FieldHead id="adv-grad-accum" label="梯度累积" tip="等效放大批量而不额外增加显存" />
            <Input
              id="adv-grad-accum" type="number" min={1} className="tabular-nums" value={state.gradAccum}
              onChange={(e) => { const n = Math.round(Number(e.target.value)); if (Number.isFinite(n) && n >= 1) onUpdateField('gradAccum', n, true); }}
            />
          </div>
          <div className="space-y-1">
            <FieldHead id="adv-optimizer" label="优化器" tip="参数更新算法，显存紧张优先 AdamW 8-bit" />
            <Select id="adv-optimizer" value={state.optimizer} onChange={(e) => onUpdateField('optimizer', e.target.value, true)}>
              {optimizerOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </Select>
          </div>
          <div className="space-y-1">
            <FieldHead id="adv-scheduler" label="学习率调度" tip="训练过程中学习率的衰减策略" />
            <Select id="adv-scheduler" value={state.scheduler} onChange={(e) => onUpdateField('scheduler', e.target.value, true)}>
              {SCHEDULER_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </Select>
          </div>
          <div className="space-y-1">
            <FieldHead id="adv-dtype" label="计算精度" tip="权重与激活精度，L4 及以上推荐 bf16" />
            <Select id="adv-dtype" value={state.dtype} onChange={(e) => onUpdateField('dtype', e.target.value as ModelProfileDtype, true)}>
              {DTYPE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </Select>
          </div>
          <div className="space-y-1">
            <FieldHead id="adv-seed" label="随机种子" tip="留空自动随机，固定整数（0–2147483647）便于复现实验" />
            <Input
              id="adv-seed" type="number" min={0} max={2147483647} step={1} className="tabular-nums" placeholder="随机"
              aria-invalid={seedInvalid || undefined}
              value={state.seed === null || Number.isNaN(state.seed) ? '' : state.seed}
              onChange={(e) => {
                const raw = e.target.value;
                if (raw === '') {
                  onUpdateField('seed', null, true);
                  return;
                }
                const n = Number(raw);
                onUpdateField('seed', Number.isFinite(n) ? n : Number.NaN, true);
              }}
            />
            {seedInvalid && (
              <div data-testid="adv-seed-error" className="text-[11px]" style={{ color: 'var(--stelaxis-red)' }}>
                随机种子需为 0–2147483647 之间的整数
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="space-y-3 pt-3" style={DIVIDER} data-testid="drawer-group-vram">
        <div className="text-xs font-semibold">显存与量化</div>
        <div className="space-y-1.5">
          <FieldHead id="adv-quantize-mode" label="量化模式" tip="对主干网络进行低比特量化以大幅降低显存" />
          <Select
            id="adv-quantize-mode" disabled={!supportsQuantize} value={state.quantizeMode}
            onChange={(e) => onUpdateField('quantizeMode', e.target.value, true)}
          >
            {quantizeOptions.map((m) => <option key={m} value={m}>{m === 'none' ? '关闭量化 (none)' : m}</option>)}
          </Select>
          {!supportsQuantize && (
            <div data-testid="adv-quantize-unsupported" className="text-[11px]" style={{ color: 'var(--stelaxis-text-secondary)' }}>
              该模型不支持主干量化
            </div>
          )}
        </div>
        <div className="space-y-1" data-testid="adv-te-cache-row">
          <div className="flex items-center justify-between gap-2">
            <FieldHead label="缓存文本嵌入" tip="预计算文本编码并卸载文本编码器节省显存" />
            <Switch checked={supportsTeCache && state.cacheTextEmbeddings} disabled={!supportsTeCache} onChange={(v) => onUpdateField('cacheTextEmbeddings', v, true)} />
          </div>
          {!supportsTeCache && (
            <div data-testid="adv-te-cache-unsupported" className="text-[11px]" style={{ color: 'var(--stelaxis-text-secondary)' }}>
              该模型不支持文本编码器缓存
            </div>
          )}
        </div>
        <div className="space-y-1" data-testid="adv-gc-row">
          <div className="flex items-center justify-between gap-2">
            <FieldHead label="梯度检查点" tip="以少量重算时间换取大幅激活显存节省" />
            <Switch checked={supportsGc && state.gradientCheckpointing} disabled={!supportsGc} onChange={(v) => onUpdateField('gradientCheckpointing', v, true)} />
          </div>
          {!supportsGc && (
            <div data-testid="adv-gc-unsupported" className="text-[11px]" style={{ color: 'var(--stelaxis-text-secondary)' }}>
              该模型不支持梯度检查点
            </div>
          )}
        </div>
      </section>

      <section className="space-y-3 pt-3" style={DIVIDER} data-testid="drawer-group-sampling">
        <div className="text-xs font-semibold">采样与保存</div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1">
            <FieldHead id="adv-save-every" label="保存间隔" tip="每隔多少步输出一次权重文件" />
            <Input
              id="adv-save-every" type="number" min={1} className="tabular-nums" value={state.saveEvery}
              onChange={(e) => { const n = Math.round(Number(e.target.value)); if (Number.isFinite(n) && n >= 1) onUpdateField('saveEvery', n, true); }}
            />
          </div>
          <div className="space-y-1">
            <FieldHead id="adv-sample-every" label="采样间隔" tip="每隔多少步生成一次中途预览样图" />
            <Input
              id="adv-sample-every" type="number" min={1} disabled={state.disableSampling || !supportsMidSample}
              className="tabular-nums" value={state.sampleEvery}
              onChange={(e) => { const n = Math.round(Number(e.target.value)); if (Number.isFinite(n) && n >= 1) onUpdateField('sampleEvery', n, true); }}
            />
          </div>
        </div>
        <div className="space-y-1" data-testid="adv-sampling-row">
          <div className="flex items-center justify-between gap-2">
            <FieldHead label="关闭中途采样" tip="开启后跳过训练中出图，加快训练并减少显存峰值" />
            <Switch checked={!supportsMidSample || state.disableSampling} disabled={!supportsMidSample} onChange={(v) => onUpdateField('disableSampling', v, true)} />
          </div>
          {!supportsMidSample && (
            <div data-testid="adv-sampling-unsupported" className="text-[11px]" style={{ color: 'var(--stelaxis-text-secondary)' }}>
              该模型不支持中途采样
            </div>
          )}
        </div>
        {!state.disableSampling && supportsMidSample && (
          <div className="space-y-1">
            <FieldHead id="adv-sample-prompts" label="采样提示词" tip="每行一条验证提示词" />
            <Textarea
              id="adv-sample-prompts" rows={3} className="text-xs" placeholder="每行输入一条采样提示词"
              value={state.samplePrompts.join('\n')}
              onChange={(e) => onUpdateField('samplePrompts', e.target.value.split('\n'), true)}
            />
          </div>
        )}
      </section>

      <section className="space-y-3 pt-3" style={DIVIDER} data-testid="drawer-group-override">
        <div className="text-xs font-semibold">断点与底模覆写</div>
        <div className="space-y-1.5" data-testid="adv-resume-row">
          <FieldHead id="adv-resume-path" label="断点检查点" tip="选填本地 .safetensors 或 .pt 文件以继续训练" />
          <PathPickerInput
            inputProps={{ id: 'adv-resume-path', disabled: !supportsResume }}
            value={supportsResume ? state.resumeCheckpointPath : ''}
            placeholder={supportsResume ? '留空从头训练' : '该模型不支持断点续训'}
            onChange={(v) => { if (supportsResume) onUpdateField('resumeCheckpointPath', v, true); }}
            onPick={supportsResume ? () => host.pickFile({ title: '选择续训检查点', extensions: ['safetensors', 'pt'] }) : undefined}
          />
          {!supportsResume && (
            <div data-testid="adv-resume-unsupported" className="text-[11px]" style={{ color: 'var(--stelaxis-text-secondary)' }}>
              该模型不支持断点续训
            </div>
          )}
        </div>
        <div className="space-y-1.5">
          <FieldHead id="adv-model-override" label="底模路径覆写" tip="留空默认使用模型画像内置底模仓库" />
          <Input
            id="adv-model-override" className="font-mono" value={state.modelNameOrPath}
            placeholder={primaryRepo || '留空使用默认底模'} onChange={(e) => onUpdateField('modelNameOrPath', e.target.value, true)}
          />
        </div>
        {extraFields.length > 0 && (
          <div className="pt-2" style={DIVIDER}>
            <SchemaForm fields={extraFields} values={state.extraConfig} onChange={onUpdateExtraField} />
          </div>
        )}
      </section>
    </InspectorDrawer>
  );
};
