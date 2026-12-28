import React, { useState } from 'react';
import { ChevronDown, Cloud, FolderOpen } from 'lucide-react';
import { Badge, InfoTooltip, Input, Switch } from '@stelaxis/ui';
import type { CloudModelOption, LocalLoraEntry, LocalWorkflowEntry } from './comfyTypes.js';

export interface ComfyLocalAssetsDrawerProps {
  workflows: LocalWorkflowEntry[];
  loras: LocalLoraEntry[];
  selectedWorkflows: string[];
  onChangeSelectedWorkflows: (next: string[]) => void;
  selectedLoras: string[];
  onChangeSelectedLoras: (next: string[]) => void;
  supportsStorageMount: boolean;
  useDrive: boolean;
  onChangeUseDrive: (next: boolean) => void;
  driveSubdir: string;
  onChangeDriveSubdir: (val: string) => void;
  hasStorageCloud: boolean;
  cloudOptions: CloudModelOption[];
  selectedCloudAssetIds: string[];
  onChangeSelectedCloudAssetIds: (next: string[]) => void;
}

const toggleValue = (list: string[], value: string, setter: (next: string[]) => void) => {
  setter(list.includes(value) ? list.filter((x) => x !== value) : [...list, value]);
};

export const ComfyLocalAssetsDrawer: React.FC<ComfyLocalAssetsDrawerProps> = ({
  workflows,
  loras,
  selectedWorkflows,
  onChangeSelectedWorkflows,
  selectedLoras,
  onChangeSelectedLoras,
  supportsStorageMount,
  useDrive,
  onChangeUseDrive,
  driveSubdir,
  onChangeDriveSubdir,
  hasStorageCloud,
  cloudOptions,
  selectedCloudAssetIds,
  onChangeSelectedCloudAssetIds,
}) => {
  const [assetsOpen, setAssetsOpen] = useState(false);
  const selected = cloudOptions.filter(opt => selectedCloudAssetIds.includes(opt.id));
  const bytes = selected.reduce((sum, opt) => sum + (opt.asset.approxBytes || 0), 0);
  const known = selected.every(opt => Boolean(opt.asset.approxBytes));

  return (
    <div className="space-y-4">
      {/* Collapsible Read-Only Local Assets Drawer */}
      <div style={{ borderColor: 'var(--stelaxis-border)' }} className="rounded-xl border overflow-hidden">
        <div style={{ background: 'var(--stelaxis-surface)' }} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
          <div className="flex items-center gap-2">
            <button type="button" aria-expanded={assetsOpen} onClick={() => setAssetsOpen((v) => !v)}
              className="flex cursor-pointer items-center gap-2 rounded-md text-xs font-medium">
              <FolderOpen className="h-3.5 w-3.5 shrink-0" />
              本机资产
              <ChevronDown className={`h-3.5 w-3.5 transition-transform ${assetsOpen ? 'rotate-180' : ''}`} />
            </button>
            <InfoTooltip content="读取本机工作流和 LoRA，可选择要同步到云端的文件。" />
          </div>
          <span className="text-xs tabular-nums" style={{ color: 'var(--stelaxis-text-secondary)' }}>
            {selectedWorkflows.length}/{workflows.length} 工作流 · {selectedLoras.length}/{loras.length} LoRA
          </span>
        </div>

        {assetsOpen ? (
          <div style={{ borderColor: 'var(--stelaxis-border)' }} className="p-3.5 border-t space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5 min-w-0">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium tabular-nums">工作流 (.json · {workflows.length})</span>
                  {workflows.length > 0 ? (
                    <button
                      type="button"
                      onClick={() =>
                        onChangeSelectedWorkflows(
                          selectedWorkflows.length === workflows.length ? [] : workflows.map((w) => w.relPath),
                        )
                      }
                      style={{ color: 'var(--stelaxis-accent)' }}
                      className="text-[11px] cursor-pointer"
                    >
                      {selectedWorkflows.length === workflows.length ? '清空' : '全选'}
                    </button>
                  ) : null}
                </div>
                {workflows.length === 0 ? (
                  <div className="text-[11px] py-2" style={{ color: 'var(--stelaxis-text-muted)' }}>
                    未发现本地 .json 工作流
                  </div>
                ) : (
                  <div className="max-h-36 overflow-y-auto space-y-1">
                    {workflows.map((wf) => (
                      <label
                        key={wf.relPath}
                        className="flex items-center gap-2 text-xs px-2 py-1 rounded-lg hover:bg-[var(--stelaxis-surface-hover)] cursor-pointer min-w-0"
                      >
                        <input
                          type="checkbox"
                          checked={selectedWorkflows.includes(wf.relPath)}
                          onChange={() => toggleValue(selectedWorkflows, wf.relPath, onChangeSelectedWorkflows)}
                        />
                        <span className="min-w-0 select-text whitespace-pre-wrap font-mono text-xs [overflow-wrap:anywhere]">{wf.relPath}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-1.5 min-w-0">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium tabular-nums">本地 LoRA (.safetensors · {loras.length})</span>
                  {loras.length > 0 ? (
                    <button
                      type="button"
                      onClick={() =>
                        onChangeSelectedLoras(
                          selectedLoras.length === loras.length ? [] : loras.map((l) => l.relPath),
                        )
                      }
                      style={{ color: 'var(--stelaxis-accent)' }}
                      className="text-[11px] cursor-pointer"
                    >
                      {selectedLoras.length === loras.length ? '清空' : '全选'}
                    </button>
                  ) : null}
                </div>
                {loras.length === 0 ? (
                  <div className="text-[11px] py-2" style={{ color: 'var(--stelaxis-text-muted)' }}>
                    暂无本地 LoRA 权重
                  </div>
                ) : (
                  <div className="max-h-36 overflow-y-auto space-y-1">
                    {loras.map((lora) => (
                      <label
                        key={lora.relPath}
                        className="flex items-center justify-between gap-2 text-xs px-2 py-1 rounded-lg hover:bg-[var(--stelaxis-surface-hover)] cursor-pointer min-w-0"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <input
                            type="checkbox"
                            checked={selectedLoras.includes(lora.relPath)}
                            onChange={() => toggleValue(selectedLoras, lora.relPath, onChangeSelectedLoras)}
                          />
                          <span className="min-w-0 select-text whitespace-pre-wrap font-mono text-xs [overflow-wrap:anywhere]">{lora.relPath}</span>
                        </span>
                        <span className="tabular-nums text-[11px] shrink-0" style={{ color: 'var(--stelaxis-text-muted)' }}>
                          {lora.sizeMb} MB
                        </span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {supportsStorageMount ? (
              <div style={{ borderColor: 'var(--stelaxis-border)' }} className="pt-2.5 border-t flex flex-wrap items-center justify-between gap-3">
                <Switch checked={useDrive} onChange={onChangeUseDrive} label="挂载云盘保存生图输出" />
                {useDrive ? (
                  <Input
                    value={driveSubdir}
                    onChange={(e) => onChangeDriveSubdir(e.target.value)}
                    placeholder="输出子目录"
                    className="w-44 h-8 text-xs font-mono"
                  />
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Optional Cloud Base Model Selector — Hidden Completely When !hasStorageCloud */}
      {hasStorageCloud ? (
        <details className="rounded-xl border overflow-hidden" style={{ borderColor: 'var(--stelaxis-border)' }}>
          <summary className="flex flex-wrap gap-2 items-center justify-between cursor-pointer text-xs px-3.5 py-2.5"
            style={{ background: 'var(--stelaxis-surface)' }}>
            <span className="inline-flex items-center gap-2 font-semibold"><Cloud size={14} />云端直下底模<ChevronDown size={14} /></span>
            <span style={{ color: 'var(--stelaxis-text-secondary)' }} aria-live="polite">
              {selected.length ? `已选 ${selected.length} 项 · ${known ? (bytes / 1e9).toFixed(2) + ' GB' : '总大小待确认'}`
                : 'Krea 2 / MOSS Image / Anima'}
            </span>
          </summary>
          <p className="px-3.5 pt-3 text-xs leading-relaxed" style={{ color: 'var(--stelaxis-text-secondary)' }}>
            启动时下载到云端画布。主干、文本编码器和 VAE 分开选择，只勾选工作流缺少的文件。使用前请核对发布方许可。
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 p-3">
            {cloudOptions.map((opt) => {
              const checked = selectedCloudAssetIds.includes(opt.id);
              return (
                <label
                  key={opt.id}
                  title={opt.asset.filename}
                  style={{
                    background: checked ? 'var(--stelaxis-accent-soft)' : 'var(--stelaxis-surface)',
                    borderColor: checked ? 'var(--stelaxis-accent)' : 'var(--stelaxis-border)',
                  }}
                  className="flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs cursor-pointer min-w-0"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleValue(selectedCloudAssetIds, opt.id, onChangeSelectedCloudAssetIds)}
                    />
                    <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{opt.label}</span>
                  </span>
                  <Badge tone={opt.cached ? 'success' : 'neutral'} className="shrink-0 tabular-nums">
                    {opt.hint}
                  </Badge>
                </label>
              );
            })}
          </div>
        </details>
      ) : null}
    </div>
  );
};
