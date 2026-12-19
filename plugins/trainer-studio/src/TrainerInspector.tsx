import React from 'react';
import { FolderOpen } from 'lucide-react';
import type { PluginClientHost, TrainingRecipe } from '@nova/plugin-sdk';
import { Button, Input, InspectorDrawer, SchemaForm, Switch } from '@nova/ui';

export interface TrainerAdvancedState {
  learningRate: number;
  resolution: number;
  batchSize: number;
  gradAccum: number;
  saveEvery: number;
  disableSampling: boolean;
  cacheTextEmbeddings: boolean;
  resumeCheckpointPath: string;
  driveSubdir: string;
  retryIntervalSec: number;
  maxAttempts: number;
  extraConfig: Record<string, unknown>;
}

interface TrainerInspectorProps {
  open: boolean;
  onClose: () => void;
  host: PluginClientHost;
  recipe: TrainingRecipe | null;
  state: TrainerAdvancedState;
  onChange: <K extends keyof TrainerAdvancedState>(key: K, value: TrainerAdvancedState[K]) => void;
}

export const TrainerInspector: React.FC<TrainerInspectorProps> = ({
  open,
  onClose,
  host,
  recipe,
  state,
  onChange,
}) => (
  <InspectorDrawer open={open} title="高级训练参数 (Inspector)" subtitle={recipe?.name} onClose={onClose}>
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1">
          <label className="text-xs font-medium">学习率 (LR)</label>
          <Input
            type="number"
            min={0.0000001}
            step="0.00001"
            value={state.learningRate}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (Number.isFinite(n) && n > 0) onChange('learningRate', n);
            }}
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium">分辨率</label>
          <Input
            type="number"
            min={64}
            step={64}
            value={state.resolution}
            onChange={(e) => {
              const n = Math.round(Number(e.target.value));
              onChange('resolution', Number.isFinite(n) && n >= 64 ? n : 1024);
            }}
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium">Batch Size</label>
          <Input
            type="number"
            min={1}
            value={state.batchSize}
            onChange={(e) => {
              const n = Math.round(Number(e.target.value));
              onChange('batchSize', Number.isFinite(n) && n >= 1 ? n : 1);
            }}
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium">梯度累积</label>
          <Input
            type="number"
            min={1}
            value={state.gradAccum}
            onChange={(e) => {
              const n = Math.round(Number(e.target.value));
              onChange('gradAccum', Number.isFinite(n) && n >= 1 ? n : 1);
            }}
          />
        </div>
        <div className="space-y-1 col-span-2">
          <label className="text-xs font-medium">保存间隔 (Save Every Steps)</label>
          <Input
            type="number"
            min={1}
            value={state.saveEvery}
            onChange={(e) => {
              const n = Math.round(Number(e.target.value));
              onChange('saveEvery', Number.isFinite(n) && n >= 1 ? n : 250);
            }}
          />
        </div>
      </div>

      <div className="space-y-2.5 pt-1">
        <Switch
          checked={state.disableSampling}
          onChange={(v) => onChange('disableSampling', v)}
          label="关闭中途采样图 (disable_sampling)"
        />
        <Switch
          checked={state.cacheTextEmbeddings}
          onChange={(v) => onChange('cacheTextEmbeddings', v)}
          label="缓存文本嵌入防 OOM (cache_text_embeddings)"
        />
      </div>

      <div className="grid grid-cols-2 gap-3 pt-2" style={{ borderTop: '1px solid var(--nova-border)' }}>
        <div className="space-y-1">
          <label className="text-xs font-medium">抢卡重试间隔（秒）</label>
          <Input
            type="number"
            min={5}
            max={600}
            value={state.retryIntervalSec}
            onChange={(e) => onChange('retryIntervalSec', Math.max(5, Number(e.target.value) || 15))}
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium">最大抢卡次数</label>
          <Input
            type="number"
            min={1}
            max={500}
            value={state.maxAttempts}
            onChange={(e) => onChange('maxAttempts', Math.max(1, Number(e.target.value) || 20))}
          />
        </div>
        <div className="space-y-1 col-span-2">
          <label className="text-xs font-medium">Drive 同步子目录（MyDrive 下）</label>
          <Input
            value={state.driveSubdir}
            onChange={(e) => onChange('driveSubdir', e.target.value)}
            placeholder="ai-toolkit"
          />
        </div>
      </div>

      <div className="space-y-1.5 pt-2" style={{ borderTop: '1px solid var(--nova-border)' }}>
        <label className="text-xs font-medium">断点续训检查点（选填 `.safetensors`）</label>
        <div className="flex gap-2">
          <Input
            value={state.resumeCheckpointPath}
            onChange={(e) => onChange('resumeCheckpointPath', e.target.value)}
            placeholder="选填本机检查点文件路径"
            className="font-mono"
          />
          <Button
            variant="secondary"
            onClick={async () => {
              const f = await host.pickFile({ title: '选择续训检查点', extensions: ['safetensors', 'pt'] });
              if (f) onChange('resumeCheckpointPath', f);
            }}
          >
            <FolderOpen className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>

      {recipe?.advancedFields.length ? (
        <div className="pt-2" style={{ borderTop: '1px solid var(--nova-border)' }}>
          <div className="text-xs font-semibold mb-3">引擎专属扩展参数</div>
          <SchemaForm
            fields={recipe.advancedFields}
            values={state.extraConfig}
            onChange={(k, v) => onChange('extraConfig', { ...state.extraConfig, [k]: v })}
          />
        </div>
      ) : null}
    </div>
  </InspectorDrawer>
);
