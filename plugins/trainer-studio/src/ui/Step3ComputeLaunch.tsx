import React from 'react';
import { AlertTriangle, ArrowLeft, Clock, Cloud, Cpu, Layers, Play, Shield, XCircle, Zap } from 'lucide-react';
import type { GpuTier } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, InfoTooltip, Input, SegmentedControl, Select, Switch } from '@nova/ui';
import {
  DEFAULT_GPU_TIERS,
  formatDurationMinutes,
  type CatalogResponse,
  type EstimateResponse,
  type ProviderCatalogItem,
  type WizardFormState,
} from './wizardTypes.js';

export interface Step3ComputeLaunchProps {
  catalog: CatalogResponse;
  state: WizardFormState;
  currentProvider: ProviderCatalogItem | null;
  estimate: EstimateResponse | null;
  estimating: boolean;
  starting: boolean;
  isRunning: boolean;
  onUpdateField: <K extends keyof WizardFormState>(key: K, value: WizardFormState[K], markDirty?: boolean) => void;
  onApplyAutoFix: (patch: Record<string, unknown>) => void;
  onPrev: () => void;
  onStart: () => void;
  onWorkflowAction: (mode: 'queue' | 'sweep') => void;
  onNavigate: (path: string) => void;
}

const CAPSULE_STYLE = { background: 'var(--nova-surface-elevated)', borderColor: 'var(--nova-border)' };
const WARN_BOX = { background: 'rgba(255,149,0,0.09)', borderColor: 'rgba(255,149,0,0.28)', color: 'var(--nova-amber)' };
const ERR_BOX = { background: 'rgba(255,59,48,0.09)', borderColor: 'rgba(255,59,48,0.28)' };

export const Step3ComputeLaunch: React.FC<Step3ComputeLaunchProps> = ({
  catalog, state, currentProvider, estimate, estimating, starting, isRunning,
  onUpdateField, onApplyAutoFix, onPrev, onStart, onWorkflowAction, onNavigate,
}) => {
  const gpuTiers = catalog.gpuTiers.length > 0 ? catalog.gpuTiers : [...DEFAULT_GPU_TIERS];
  const selectedGpu = gpuTiers.find((g) => g.tier === state.hardware);
  const isProtectedGpu = Boolean(selectedGpu?.isProtected || state.hardware === 'G4');
  const errorConflicts = (estimate?.conflicts ?? []).filter((c) => c.severity === 'error');
  const vramOver = Boolean(estimate && estimate.estimatedVramGb > estimate.gpuVramGb);
  const vramWarn = Boolean(estimate && !vramOver && estimate.estimatedVramGb > estimate.gpuVramGb * 0.85);

  const disabledReason = isRunning
    ? '当前已有训练运行中'
    : catalog.providers.length === 0
      ? '请先启用云端算力插件'
      : currentProvider && !currentProvider.supportsDirTransfer
        ? '当前算力插件不支持目录传输'
        : !state.datasetId
          ? '请先选择数据集'
          : !state.engineId
            ? '请先启用训练引擎'
            : errorConflicts.length > 0
              ? '存在未解决的参数错误'
              : '';

  const canStart = !starting && !estimating && !disabledReason;

  return (
    <div className="space-y-4 min-w-0">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 min-w-0" data-testid="summary-capsules">
        <div style={CAPSULE_STYLE} className="rounded-2xl border px-4 py-3 flex items-center justify-between gap-2 min-w-0 tabular-nums">
          <span className="text-xs" style={{ color: 'var(--nova-text-secondary)' }}>预估显存</span>
          <Badge tone={vramOver ? 'danger' : vramWarn ? 'warning' : 'success'}>
            {estimate ? `${estimate.estimatedVramGb.toFixed(1)} / ${estimate.gpuVramGb.toFixed(1)} GB` : '--'}
          </Badge>
        </div>
        <div style={CAPSULE_STYLE} className="rounded-2xl border px-4 py-3 flex items-center justify-between gap-2 min-w-0 tabular-nums">
          <span className="text-xs" style={{ color: 'var(--nova-text-secondary)' }}>预估耗时</span>
          <Badge tone="neutral">{estimate ? formatDurationMinutes(estimate.estimatedDurationMin) : '--'}</Badge>
        </div>
        <div style={CAPSULE_STYLE} className="rounded-2xl border px-4 py-3 flex items-center justify-between gap-2 min-w-0 tabular-nums">
          <span className="text-xs" style={{ color: 'var(--nova-text-secondary)' }}>预估 CU</span>
          <Badge tone="accent">{estimate ? `${estimate.estimatedCu.toFixed(2)} CU` : '--'}</Badge>
        </div>
      </div>

      <Card elevated className="min-w-0">
        <CardHeader>
          <div className="flex items-center gap-2 min-w-0">
            <Cpu className="w-4 h-4 shrink-0" style={{ color: 'var(--nova-accent)' }} />
            <CardTitle>算力配置</CardTitle>
          </div>
          {isProtectedGpu && <Badge tone="accent"><Shield className="w-3 h-3" />G4 受保护</Badge>}
        </CardHeader>
        <CardContent className="space-y-4">
          {catalog.providers.length === 0 && (
            <div style={WARN_BOX} className="rounded-xl border px-3.5 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2 min-w-0"><AlertTriangle className="w-4 h-4 shrink-0" /><span>未启用云端算力插件</span></div>
              <Button variant="secondary" size="sm" onClick={() => onNavigate('/plugins')}>前往插件中心</Button>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 min-w-0">
            {catalog.providers.length > 1 && (
              <div className="space-y-1.5 min-w-0">
                <label htmlFor="compute-provider" className="text-xs font-medium">算力插件</label>
                <Select id="compute-provider" value={state.providerId} onChange={(e) => onUpdateField('providerId', e.target.value)}>
                  {catalog.providers.map((p) => <option key={p.id} value={p.id}>{p.displayName}</option>)}
                </Select>
              </div>
            )}

            <div className="space-y-1.5 min-w-0">
              <div className="flex items-center gap-1.5">
                <label htmlFor="compute-hardware" className="text-xs font-medium">目标显卡</label>
                <InfoTooltip content="不同规格显存与 CU 消耗不同，切换后实时重算显存预算" label="目标显卡说明" />
              </div>
              <Select id="compute-hardware" value={state.hardware} onChange={(e) => onUpdateField('hardware', e.target.value as GpuTier)}>
                {gpuTiers.map((g) => <option key={g.tier} value={g.tier}>{g.label}</option>)}
              </Select>
            </div>

            <div className="space-y-1.5 min-w-0">
              <div className="flex items-center gap-1.5">
                <label htmlFor="compute-reuse-session" className="text-xs font-medium">复用会话</label>
                <InfoTooltip content="填写已有云端会话名以跳过新开卡，复用实例不会自动停卡" label="复用会话说明" />
              </div>
              <Input
                id="compute-reuse-session" className="font-mono" value={state.reuseSession} placeholder="留空自动新开"
                onChange={(e) => onUpdateField('reuseSession', e.target.value)}
              />
            </div>

            <div className="space-y-1.5 min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-medium">最小显存</span>
                <InfoTooltip content="过滤低于指定显存容量的云端实例" label="最小显存说明" />
              </div>
              <SegmentedControl
                className="flex-wrap tabular-nums" value={String(state.minVramGb)}
                onChange={(v) => onUpdateField('minVramGb', Number(v))}
                options={[{ value: '0', label: '不限' }, { value: '22', label: '22G' }, { value: '40', label: '40G' }, { value: '75', label: '75G' }]}
              />
            </div>
          </div>

          {state.hardware === 'A100' && (
            <div className="flex items-center justify-between gap-2 pt-1">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-medium">高显存模式</span>
                <InfoTooltip content="按 80 GB 显存规格评估 A100 实例" label="高显存模式说明" />
              </div>
              <Switch checked={state.highMem} onChange={(v) => onUpdateField('highMem', v)} />
            </div>
          )}
        </CardContent>
      </Card>

      {catalog.hasStorageCloud && (
        <Card elevated className="min-w-0" data-testid="storage-cloud-section">
          <CardHeader>
            <div className="flex items-center gap-2 min-w-0">
              <Cloud className="w-4 h-4 shrink-0" style={{ color: 'var(--nova-accent)' }} />
              <CardTitle>底模下载源</CardTitle>
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-medium">启用云端缓存</span>
                <InfoTooltip content="优先复用已缓存底模，减少重复下载耗时" label="启用云端缓存说明" />
              </div>
              <Switch checked={state.useCloudCache} onChange={(v) => onUpdateField('useCloudCache', v)} />
            </div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-medium">优先镜像源</span>
                <InfoTooltip content="优先通过国内镜像拉取底模权重" label="优先镜像源说明" />
              </div>
              <Switch checked={state.preferMirror} onChange={(v) => onUpdateField('preferMirror', v)} />
            </div>
          </CardContent>
        </Card>
      )}

      <Card elevated className="min-w-0">
        <CardHeader><CardTitle>收尾动作</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-medium">完训自动停卡</span>
              <InfoTooltip
                content={isProtectedGpu ? 'G4 实例受保护，绝不自动释放或停卡' : '权重确认落盘后自动释放新开云卡，复用会话与失败回传不自动停卡'}
                label="完训自动停卡说明"
              />
            </div>
            <Switch
              checked={!isProtectedGpu && !state.reuseSession.trim() && state.autoStopOnFinish}
              disabled={isProtectedGpu || Boolean(state.reuseSession.trim())}
              onChange={(v) => onUpdateField('autoStopOnFinish', v)}
            />
          </div>

          {currentProvider?.supportsStorageMount && (
            <div className="space-y-2.5 pt-2" style={{ borderTop: '1px solid var(--nova-border)' }}>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-medium">备份至云盘</span>
                  <InfoTooltip content="训练期间将权重同步备份至挂载云盘目录" label="备份至云盘说明" />
                </div>
                <Switch checked={state.useDrive} onChange={(v) => onUpdateField('useDrive', v)} />
              </div>
              {state.useDrive && (
                <div className="space-y-1">
                  <label htmlFor="compute-drive-subdir" className="text-xs font-medium">云盘子目录</label>
                  <Input id="compute-drive-subdir" value={state.driveSubdir} placeholder="ai-toolkit" onChange={(e) => onUpdateField('driveSubdir', e.target.value)} />
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {errorConflicts.length > 0 && (
        <div className="space-y-2" data-testid="step3-error-conflicts">
          {errorConflicts.map((c) => {
            const hasFix = Boolean(c.autoFixPatch && Object.keys(c.autoFixPatch).length > 0);
            return (
              <div key={c.id} style={ERR_BOX} className="rounded-xl border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <XCircle className="w-4 h-4 shrink-0" style={{ color: 'var(--nova-red)' }} />
                  <span className="break-words">{c.message}</span>
                </div>
                {hasFix && c.autoFixPatch && (
                  <Button variant="secondary" size="sm" onClick={() => onApplyAutoFix(c.autoFixPatch!)}>
                    <Zap className="w-3.5 h-3.5" />
                    一键修复
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button variant="secondary" onClick={onPrev}><ArrowLeft className="w-3.5 h-3.5" />上一步</Button>
        <div className="flex flex-wrap items-center gap-2">
          {disabledReason && <span className="text-xs" style={{ color: 'var(--nova-text-secondary)' }}>{disabledReason}</span>}
          {catalog.hasWorkflowAutomation && (
            <>
              <Button variant="secondary" disabled={!canStart} onClick={() => onWorkflowAction('queue')}><Clock className="w-3.5 h-3.5" />加入队列</Button>
              <Button variant="secondary" disabled={!canStart} onClick={() => onWorkflowAction('sweep')}><Layers className="w-3.5 h-3.5" />批量对比实验</Button>
            </>
          )}
          <Button variant="primary" disabled={!canStart} onClick={onStart}>
            <Play className="w-3.5 h-3.5" />
            {starting ? '启动中...' : '启动训练'}
          </Button>
        </div>
      </div>
    </div>
  );
};
