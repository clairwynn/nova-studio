import React, { useMemo, useState } from 'react';
import { AlertTriangle, ArrowLeft, ArrowRight, Save, Sliders, XCircle, Zap } from 'lucide-react';
import type { ModelProfile } from '@stelaxis/plugin-sdk';
import {
  Badge, Button, Card, CardContent, CardHeader, CardTitle, InfoTooltip, Input, Modal, SegmentedControl, VramBudgetBar,
} from '@stelaxis/ui';
import type { EstimateResponse, WizardFormState } from './wizardTypes.js';

export interface Step2ParamsPanelProps {
  state: WizardFormState;
  profile: ModelProfile | null;
  estimate: EstimateResponse | null;
  estimating: boolean;
  estimateError: string | null;
  savingPreset: boolean;
  onUpdateField: <K extends keyof WizardFormState>(key: K, value: WizardFormState[K], markDirty?: boolean) => void;
  onApplyAutoFix: (patch: Record<string, unknown>) => void;
  onSavePreset: (name: string) => Promise<boolean>;
  onOpenAdvanced: () => void;
  onPrev: () => void;
  onNext: () => void;
}

const ParamLabel: React.FC<{ htmlFor?: string; text: string; tip: string }> = ({ htmlFor, text, tip }) => (
  <div className="flex items-center gap-1.5">
    {htmlFor ? <label htmlFor={htmlFor} className="text-xs font-medium">{text}</label> : <span className="text-xs font-medium">{text}</span>}
    <InfoTooltip content={tip} label={`${text}说明`} />
  </div>
);

export const Step2ParamsPanel: React.FC<Step2ParamsPanelProps> = ({
  state, profile, estimate, estimating, estimateError, savingPreset,
  onUpdateField, onApplyAutoFix, onSavePreset, onOpenAdvanced, onPrev, onNext,
}) => {
  const [presetModalOpen, setPresetModalOpen] = useState(false);
  const [presetName, setPresetName] = useState('');

  const resolutionOptions = useMemo(() => {
    const base = profile?.capabilities.supportedResolutions?.length ? [...profile.capabilities.supportedResolutions] : [512, 768, 1024];
    if (!base.includes(state.resolution)) base.push(state.resolution);
    return base.sort((a, b) => a - b).map((r) => ({ value: String(r), label: `${r}` }));
  }, [profile, state.resolution]);

  const conflicts = estimate?.conflicts ?? [];
  const hasTopAutoFix = Boolean(estimate?.autoFixPatch && Object.keys(estimate.autoFixPatch).length > 0);
  const fixableCount = conflicts.filter((c) => c.autoFixPatch && Object.keys(c.autoFixPatch).length > 0).length;

  const handleConfirmPreset = async () => {
    const trimmed = presetName.trim();
    if (!trimmed || savingPreset) return;
    if (await onSavePreset(trimmed)) {
      setPresetName('');
      setPresetModalOpen(false);
    }
  };

  return (
    <div className="space-y-4 min-w-0">
      <Card elevated className="min-w-0">
        <CardHeader className="flex-wrap">
          <div className="flex items-center gap-2 min-w-0">
            <CardTitle>核心参数</CardTitle>
            {profile && <Badge tone="neutral">{profile.name}</Badge>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary" size="sm" disabled={!state.engineId || !(state.profileId || state.recipeId)}
              onClick={() => { setPresetName(state.jobName.trim() || profile?.name || ''); setPresetModalOpen(true); }}
            >
              <Save className="w-3.5 h-3.5" />
              存为预设
            </Button>
            <Button variant="secondary" size="sm" onClick={onOpenAdvanced}>
              <Sliders className="w-3.5 h-3.5" />
              高级参数
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          <div data-testid="core-params-grid" className="grid grid-cols-1 sm:grid-cols-2 gap-4 min-w-0">
            <div className="space-y-1.5 min-w-0">
              <ParamLabel htmlFor="param-job-name" text="任务名称" tip="输出权重文件名与训练记录标识" />
              <Input id="param-job-name" value={state.jobName} placeholder="stelaxis_lora_v1" onChange={(e) => onUpdateField('jobName', e.target.value, true)} />
            </div>

            <div className="space-y-1.5 min-w-0">
              <ParamLabel htmlFor="param-trigger-word" text="触发词" tip="选填，推理时用于激活当前画风或角色特征" />
              <Input id="param-trigger-word" value={state.triggerWord} placeholder="ohwx style" onChange={(e) => onUpdateField('triggerWord', e.target.value, true)} />
            </div>

            <div className="space-y-1.5 min-w-0">
              <ParamLabel htmlFor="param-steps" text="总步数" tip="完整训练的迭代总步数，建议 1000 至 3000" />
              <Input
                id="param-steps" type="number" min={1} className="tabular-nums" value={state.steps}
                onChange={(e) => { const n = Math.round(Number(e.target.value)); if (Number.isFinite(n) && n >= 1) onUpdateField('steps', n, true); }}
              />
            </div>

            <div className="space-y-1.5 min-w-0">
              <ParamLabel htmlFor="param-lora-rank" text="LoRA Rank" tip="低秩适配维度，数值越大容量越高且显存开销略增" />
              <Input
                id="param-lora-rank" type="number" min={1} className="tabular-nums" value={state.loraRank}
                onChange={(e) => { const n = Math.round(Number(e.target.value)); if (Number.isFinite(n) && n >= 1) onUpdateField('loraRank', n, true); }}
              />
            </div>

            <div className="space-y-1.5 min-w-0">
              <ParamLabel htmlFor="param-learning-rate" text="学习率" tip="优化器步长，常用 0.0001" />
              <Input
                id="param-learning-rate" type="number" min={0.0000001} step="0.00001" className="tabular-nums" value={state.learningRate}
                onChange={(e) => { const n = Number(e.target.value); if (Number.isFinite(n) && n > 0) onUpdateField('learningRate', n, true); }}
              />
            </div>

            <div className="space-y-1.5 min-w-0">
              <ParamLabel text="分辨率" tip="训练图像目标边长像素，越大显存占用越高" />
              <SegmentedControl
                className="flex-wrap tabular-nums" value={String(state.resolution)}
                onChange={(v) => onUpdateField('resolution', Number(v), true)} options={resolutionOptions}
              />
            </div>
          </div>
        </CardContent>
      </Card>

      <Card elevated className="min-w-0">
        <CardHeader className="flex-wrap">
          <div className="flex items-center gap-2 min-w-0">
            <CardTitle>显存与校验</CardTitle>
            <Badge tone="neutral" className="tabular-nums">
              {state.hardware}{estimate ? ` · ${estimate.gpuVramGb.toFixed(1)} GB` : ''}
            </Badge>
            {estimating && <Badge tone="accent">估算中</Badge>}
          </div>
          <div className="flex items-center gap-2">
            {hasTopAutoFix && fixableCount > 1 && estimate?.autoFixPatch && (
              <Button variant="secondary" size="sm" onClick={() => onApplyAutoFix(estimate.autoFixPatch!)}>
                <Zap className="w-3.5 h-3.5" />
                全部修复
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={onNext}>更换显卡</Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3.5">
          {estimateError ? (
            <div
              style={{ background: 'rgba(255,59,48,0.10)', borderColor: 'rgba(255,59,48,0.28)', color: 'var(--stelaxis-red)' }}
              className="rounded-xl border px-3.5 py-2.5 text-xs flex items-center gap-2"
            >
              <XCircle className="w-4 h-4 shrink-0" />
              <span>{estimateError}</span>
            </div>
          ) : estimate ? (
            <VramBudgetBar estimatedGb={estimate.estimatedVramGb} capacityGb={estimate.gpuVramGb} segments={estimate.vramSegments} />
          ) : (
            <div className="text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>等待显存估算...</div>
          )}

          {conflicts.length > 0 && (
            <div className="space-y-2" data-testid="conflict-list">
              {conflicts.map((conflict) => {
                const isErr = conflict.severity === 'error';
                const hasFix = Boolean(conflict.autoFixPatch && Object.keys(conflict.autoFixPatch).length > 0);
                const isVramErr = conflict.id === 'vram-hardware-insufficient' || conflict.id === 'vram-budget-exceeded';
                return (
                  <div
                    key={conflict.id}
                    data-testid={`conflict-${conflict.id}`}
                    style={{
                      background: isErr ? 'rgba(255,59,48,0.09)' : 'rgba(255,149,0,0.09)',
                      borderColor: isErr ? 'rgba(255,59,48,0.28)' : 'rgba(255,149,0,0.28)',
                    }}
                    className="rounded-xl border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <div className="flex items-start gap-2 min-w-0 flex-1">
                      {isErr ? (
                        <XCircle className="w-4 h-4 shrink-0 mt-0.5" style={{ color: 'var(--stelaxis-red)' }} />
                      ) : (
                        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" style={{ color: 'var(--stelaxis-amber)' }} />
                      )}
                      <div className="min-w-0 space-y-0.5">
                        <div className="font-medium break-words">{conflict.message}</div>
                        {isErr && !hasFix && (
                          <div className="text-[11px]" style={{ color: 'var(--stelaxis-text-secondary)' }}>
                            {isVramErr ? '当前显卡显存不足，请前往第 3 步更换更高显存规格' : '请检查并修正对应参数后重试'}
                          </div>
                        )}
                      </div>
                    </div>
                    {hasFix && conflict.autoFixPatch ? (
                      <Button
                        type="button" variant="secondary" size="sm" data-testid={`autofix-${conflict.id}`}
                        onClick={() => onApplyAutoFix(conflict.autoFixPatch!)}
                      >
                        <Zap className="w-3.5 h-3.5" />
                        一键修复
                      </Button>
                    ) : isErr && isVramErr ? (
                      <Button type="button" variant="secondary" size="sm" onClick={onNext}>去换卡</Button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <div className="flex items-center justify-between gap-3">
        <Button variant="secondary" onClick={onPrev}><ArrowLeft className="w-3.5 h-3.5" />上一步</Button>
        <Button variant="primary" onClick={onNext}>下一步<ArrowRight className="w-3.5 h-3.5" /></Button>
      </div>

      <Modal
        open={presetModalOpen} title="存为预设" onClose={() => setPresetModalOpen(false)}
        closeDisabled={savingPreset} onConfirm={() => void handleConfirmPreset()} confirmDisabled={!presetName.trim() || savingPreset}
      >
        <div className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="preset-name-input" className="text-xs font-medium">预设名称</label>
            <Input
              id="preset-name-input" value={presetName} onChange={(e) => setPresetName(e.target.value)}
              placeholder="例如：Anima L4 日常配置" autoFocus
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" disabled={savingPreset} onClick={() => setPresetModalOpen(false)}>取消</Button>
            <Button variant="primary" disabled={!presetName.trim() || savingPreset} onClick={() => void handleConfirmPreset()}>
              {savingPreset ? '保存中...' : '保存'}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
};
