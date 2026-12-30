import React, { useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, Play } from 'lucide-react';
import type { GpuTier, ModelAssetSource, RunRecord } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, CardContent, InfoTooltip, Input, Select } from '@stelaxis/ui';
import { ComfyCustomNodesEditor } from './ComfyCustomNodesEditor.js';
import { ComfyCatalogPicker } from './ComfyCatalogPicker.js';
import { ComfyFallbackTiers } from './ComfyFallbackTiers.js';
import { assetTargetKey, type CatalogHost } from '../catalogContract.js';
import { ComfyPresetPicker } from './ComfyPresetPicker.js';
import { ComfyLocalAssetsDrawer } from './ComfyLocalAssetsDrawer.js';
import { collectMetaPendingCount, isPendingOutcomeMessage } from './comfyPayload.js';
import {
  buildCloudModelOptions, GPU_TIER_OPTIONS, validateLocalPortInput,
  type CloudModelOption, type ComfyCustomNodeSpec, type ComfyMetaResponse, type ComfyPreset, type PortCheckResponse,
} from './comfyTypes.js';

export interface ComfyLauncherProps {
  meta: ComfyMetaResponse | null;
  presets: ComfyPreset[];
  presetId: string;
  onSelectPreset: (id: string) => void;
  customNodes: ComfyCustomNodeSpec[];
  onChangeCustomNodes: (next: ComfyCustomNodeSpec[]) => void;
  onSavePreset: (input: { id: string; name: string; customNodes: ComfyCustomNodeSpec[] }) => Promise<boolean>;
  onDeletePreset: (id: string) => Promise<void | boolean>;
  savingPreset: boolean;
  providerId: string; onChangeProviderId: (id: string) => void;
  hardware: GpuTier; onChangeHardware: (hw: GpuTier) => void;
  fallbackTiers?: GpuTier[]; onChangeFallbackTiers?: (next: GpuTier[]) => void;
  reuseSession: string; onChangeReuseSession: (name: string) => void;
  localPort: string; onChangeLocalPort: (val: string) => void; onBlurLocalPort: () => void;
  portCheck: PortCheckResponse | null; checkingPort: boolean; onUseSuggestedPort: (port: number) => void;
  selectedWorkflows: string[]; onChangeSelectedWorkflows: (next: string[]) => void;
  selectedLoras: string[]; onChangeSelectedLoras: (next: string[]) => void;
  useDrive: boolean; onChangeUseDrive: (next: boolean) => void;
  driveSubdir: string; onChangeDriveSubdir: (val: string) => void;
  selectedCloudAssetIds: string[];
  storageAvailable?: boolean;
  catalogHost?: CatalogHost;
  assetShelf?: React.ReactNode;
  onChangeSelectedCloudAssetIds: (next: string[]) => void;
  inspection?: React.ReactNode;
  environmentInfo?: React.ReactNode;
  computeInfo?: React.ReactNode;
  starting: boolean;
  linkedSelectionBlocked?: boolean;
  onStart: (cloudAssets: ModelAssetSource[]) => void;
  onOpenPlugins: () => void;
  dismissedFailedRun?: RunRecord | null;
  onReopenFailedRun?: () => void;
}

export const ComfyLauncher: React.FC<ComfyLauncherProps> = (p) => {
  const [customJsonValid, setCustomJsonValid] = useState(true);
  const cloudLabels = useRef(new Map<string, string>());

  const providers = p.meta?.providers ?? [];
  const hasCompute = p.meta ? p.meta.hasComputeProvider && providers.length > 0 : true;
  const curProv = providers.find((item) => item.id === p.providerId) ?? providers[0] ?? null;
  const sessions = curProv?.sessions ?? [];
  const activePreset = p.presets.find((item) => item.id === p.presetId) ?? p.presets[0] ?? null;
  const localPortCheck = validateLocalPortInput(p.localPort);

  const hasStorage = p.storageAvailable !== false && Boolean(p.meta?.hasStorageCloud);
  const [catalog, setCatalog] = useState<CloudModelOption[]>([]);
  const listed = useMemo(
    () => hasStorage ? buildCloudModelOptions(activePreset, p.meta?.cachedCloudModels ?? []) : [],
    [hasStorage, p.meta?.cachedCloudModels, activePreset],
  );
  const cloudOptions = hasStorage ? [...listed, ...catalog] : [];
  for (const option of cloudOptions) cloudLabels.current.set(option.id, option.label);
  const missingCloud = p.selectedCloudAssetIds.filter((id) => !cloudOptions.some((option) => option.id === id));
  const missingLoras = p.selectedLoras.filter((file) => !p.meta?.loras.some((item) => item.relPath === file));
  const missingReuseSession = Boolean(p.reuseSession && !sessions.some((session) => session.name === p.reuseSession));
  const missingAssets = missingLoras.length > 0 || missingCloud.length > 0;

  const portInvalid = !localPortCheck.ok || (p.portCheck !== null && !p.portCheck.valid);
  const portConflict = Boolean(p.portCheck && p.portCheck.valid && p.portCheck.occupied);
  const portErrorText = !localPortCheck.ok ? localPortCheck.error : p.portCheck?.error;
  const pendingCount = collectMetaPendingCount(p.meta);
  const hasPendingNotice = pendingCount > 0 || Boolean(p.meta?.latestRetryableRun?.pendingVerification) || isPendingOutcomeMessage(p.dismissedFailedRun?.metrics.message);

  const disabledHint = !hasCompute ? '请先启用算力插件' : portInvalid ? '请填写有效本地端口' : p.presetId === 'custom' && !customJsonValid ? '自定义节点 JSON 有误' : null;
  const canStart = !missingAssets && !missingReuseSession && !p.linkedSelectionBlocked && !p.starting && !p.checkingPort && !disabledHint && Boolean(p.meta);

  const addCatalogAsset = (option: CloudModelOption) => {
    const ids = p.selectedCloudAssetIds;
    if (ids.includes(option.id)) return '该文件已在启动资产中';
    if (ids.length >= 16) return '一次启动最多添加 16 个云端权重';
    if (cloudOptions.some(row => ids.includes(row.id) && assetTargetKey(row.asset) === assetTargetKey(option.asset)))
      return '目标位置已有同名权重，请先移除原文件';
    setCatalog(rows => rows.some(row => row.id === option.id) ? rows : [...rows, option]);
    p.onChangeSelectedCloudAssetIds([...ids, option.id]);
  };
  const handleLaunch = () => {
    if (!canStart) return;
    const picked = cloudOptions.filter((o) => p.selectedCloudAssetIds.includes(o.id)).map((o) => o.asset);
    p.onStart(picked);
  };

  return (
    <div className="max-w-3xl mx-auto space-y-4">
      {p.meta && !hasCompute ? (
        <div style={{ background: 'rgba(255,149,0,0.1)', border: '1px solid rgba(255,149,0,0.3)', color: 'var(--stelaxis-amber)' }} className="rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>未启用云端算力插件，暂无法启动云端实例。</span>
          </div>
          <Button type="button" variant="secondary" size="sm" onClick={p.onOpenPlugins}>前往插件</Button>
        </div>
      ) : null}

      {hasPendingNotice || p.dismissedFailedRun ? (
        <div style={{ background: 'rgba(255,149,0,0.1)', border: '1px solid rgba(255,149,0,0.3)', color: 'var(--stelaxis-amber)' }} className="rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>
              {hasPendingNotice
                ? '存在待核对的原开卡请求：此处启动将发起全新部署（新请求键），如需重试原请求请返回原任务。'
                : '此处启动将发起全新部署；如需沿用原请求身份重试，可返回上一笔失败任务。'}
            </span>
          </div>
          {p.dismissedFailedRun && p.onReopenFailedRun ? (
            <Button type="button" variant="secondary" size="sm" onClick={p.onReopenFailedRun}>查看原任务</Button>
          ) : null}
        </div>
      ) : null}

      <Card elevated>
        <CardContent className="space-y-5">
          <div className="space-y-2.5">
            <div className="flex items-center gap-1.5">
              <span className="text-[14px] font-semibold">环境预设</span>
              <InfoTooltip content="选择云端 ComfyUI 预装节点环境，或自定义 JSON 节点清单" />
            </div>
            <ComfyPresetPicker presets={p.presets} presetId={p.presetId} customNodeCount={p.customNodes.length} onSelect={p.onSelectPreset} onDelete={p.onDeletePreset} />
            {p.presetId === 'custom' ? (
              <ComfyCustomNodesEditor
                nodes={p.customNodes}
                onChange={p.onChangeCustomNodes}
                onJsonValidChange={setCustomJsonValid}
                onSavePreset={p.onSavePreset}
                savingPreset={p.savingPreset}
              />
            ) : null}
          </div>

          {p.environmentInfo}
        </CardContent>
      </Card>
      <Card elevated>
        <CardContent className="space-y-4">
          <h2 className="text-[14px] font-semibold">工作流与资产</h2>
          <ComfyLocalAssetsDrawer
            workflows={p.meta?.workflows ?? []}
            loras={p.meta?.loras ?? []}
            selectedWorkflows={p.selectedWorkflows}
            onChangeSelectedWorkflows={p.onChangeSelectedWorkflows}
            selectedLoras={p.selectedLoras}
            onChangeSelectedLoras={p.onChangeSelectedLoras}
            supportsStorageMount={Boolean(!p.computeInfo && curProv?.supportsStorageMount)}
            useDrive={p.useDrive}
            onChangeUseDrive={p.onChangeUseDrive}
            driveSubdir={p.driveSubdir}
            onChangeDriveSubdir={p.onChangeDriveSubdir}
            hasStorageCloud={hasStorage}
            cloudOptions={cloudOptions}
            selectedCloudAssetIds={p.selectedCloudAssetIds}
            onChangeSelectedCloudAssetIds={p.onChangeSelectedCloudAssetIds}
          />

          {p.assetShelf}
          {hasStorage && p.catalogHost && <ComfyCatalogPicker host={p.catalogHost} add={addCatalogAsset} shardPreflight={p.meta?.catalogShardPreflight} />}

          {missingAssets ? (
            <div className="space-y-1.5 text-xs" data-testid="comfy-missing-assets" style={{ color: 'var(--stelaxis-amber)' }}>
              <p>已选资产当前不可用，请恢复后刷新，或移除后重新选择。</p>
              {missingLoras.map((file) => (
                <div key={file} className="flex flex-wrap items-center gap-2">
                  <span className="break-all">本机 LoRA · {file}</span>
                  <Button size="sm" variant="ghost" onClick={() => p.onChangeSelectedLoras(p.selectedLoras.filter((item) => item !== file))}>移除</Button>
                </div>
              ))}
              {missingCloud.map((id) => (
                <div key={id} className="flex flex-wrap items-center gap-2">
                  <span className="break-all">云端模型 · {cloudLabels.current.get(id) ?? '已选模型'}</span>
                  <Button size="sm" variant="ghost" onClick={() => p.onChangeSelectedCloudAssetIds(p.selectedCloudAssetIds.filter((item) => item !== id))}>移除</Button>
                </div>
              ))}
            </div>
          ) : null}

          {p.inspection}
        </CardContent>
      </Card>
      <Card elevated>
        <CardContent className="space-y-4">
          <h2 className="text-[14px] font-semibold">算力与端口</h2>
          <div className="space-y-3">
            {providers.length > 1 ? (
              <div className="space-y-1.5">
                <label className="text-xs font-medium">算力提供器</label>
                <Select value={p.providerId} onChange={(e) => p.onChangeProviderId(e.target.value)}>
                  {providers.map((item) => <option key={item.id} value={item.id}>{item.displayName}</option>)}
                </Select>
              </div>
            ) : null}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-1.5 min-w-0">
                <div className="flex items-center gap-1.5">
                  <label className="text-xs font-medium">云端显卡</label>
                  <InfoTooltip content="复用已有实例时沿用原实例显卡" />
                </div>
                <Select value={p.hardware} disabled={Boolean(p.reuseSession)} onChange={(e) => p.onChangeHardware(e.target.value as GpuTier)}>
                  {GPU_TIER_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                </Select>
              </div>
              <div className="space-y-1.5 min-w-0">
                <div className="flex items-center gap-1.5">
                  <label className="text-xs font-medium">云端会话</label>
                  <InfoTooltip content="选择已有实例直接复用，不重开新卡" />
                </div>
                <Select value={p.reuseSession} data-testid="comfy-reuse-session" onChange={(e) => p.onChangeReuseSession(e.target.value)}>
                  <option value="">新建云端实例</option>
                  {missingReuseSession ? <option value={p.reuseSession} disabled>{p.reuseSession}（不可用）</option> : null}
                  {sessions.map((s) => (
                    <option key={s.name} value={s.name}>复用 · {s.name} ({s.gpuName || s.hardware}) · 不重开卡</option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1.5 min-w-0">
                <div className="flex items-center gap-1.5">
                  <label className="text-xs font-medium">本地端口</label>
                  <InfoTooltip content="映射至本机 127.0.0.1 端口（1024–65535，8080 保留）" />
                </div>
                <Input value={p.localPort} onChange={(e) => p.onChangeLocalPort(e.target.value)} onBlur={p.onBlurLocalPort} placeholder="8188" className="font-mono tabular-nums" />
              </div>
            </div>

            {p.onChangeFallbackTiers ? (
              <ComfyFallbackTiers hardware={p.hardware} selected={p.fallbackTiers ?? []} disabled={Boolean(p.reuseSession)} onChange={p.onChangeFallbackTiers} />
            ) : null}

            {missingReuseSession ? (
              <p className="text-xs" data-testid="comfy-missing-reuse-session" style={{ color: 'var(--stelaxis-amber)' }}>已选会话「{p.reuseSession}」不可用，请重新选择云端会话。</p>
            ) : p.reuseSession ? (
              <div className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--stelaxis-green)' }}>
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>已选复用实例「{p.reuseSession}」，直接复用不重开卡</span>
              </div>
            ) : null}

            {portInvalid || portConflict ? (
              <div
                style={{
                  background: portInvalid ? 'rgba(255,59,48,0.1)' : 'rgba(255,149,0,0.1)',
                  border: `1px solid ${portInvalid ? 'rgba(255,59,48,0.3)' : 'rgba(255,149,0,0.3)'}`,
                  color: portInvalid ? 'var(--stelaxis-red)' : 'var(--stelaxis-amber)',
                }}
                className="rounded-xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <span className="flex items-center gap-1.5 min-w-0">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span className="tabular-nums">{portErrorText || `端口 :${p.localPort} 被占用，启动时自动更换`}</span>
                </span>
                {p.portCheck?.suggestedPort ? (
                  <Button type="button" variant="secondary" size="sm" className="tabular-nums" onClick={() => p.onUseSuggestedPort(p.portCheck!.suggestedPort!)}>
                    切换至 :{p.portCheck.suggestedPort}
                  </Button>
                ) : null}
              </div>
            ) : p.portCheck?.available && !p.checkingPort ? (
              <div className="text-[11px] tabular-nums" style={{ color: 'var(--stelaxis-text-muted)' }}>
                {p.portCheck.managedByComfy ? `端口 :${p.portCheck.port} 已由当前隧道托管` : `端口 :${p.portCheck.port} 可用`}
              </div>
            ) : null}
          </div>

          {p.computeInfo}
          <div style={{ borderColor: 'var(--stelaxis-border)' }} className="pt-3 border-t flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs tabular-nums" style={{ color: disabledHint ? 'var(--stelaxis-amber)' : 'var(--stelaxis-text-muted)' }}>
              {disabledHint ?? (p.reuseSession ? `复用 ${p.reuseSession} · :${p.localPort}` : `${p.hardware} · :${p.localPort}`)}
            </span>
            <Button type="button" variant="primary" size="lg" data-testid="btn-comfy-start" disabled={!canStart} onClick={handleLaunch}>
              {p.starting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
              {p.starting ? '启动中…' : '启动 ComfyUI'}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
};
