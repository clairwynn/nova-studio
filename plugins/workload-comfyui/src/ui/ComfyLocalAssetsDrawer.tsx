import React, { useState } from 'react';
import { ChevronDown, Cloud, FolderOpen } from 'lucide-react';
import { Badge, InfoTooltip, Input, Switch } from '@nova/ui';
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

  return (
    <div className="space-y-4">
      {/* Collapsible Read-Only Local Assets Drawer */}
      <div style={{ borderColor: 'var(--nova-border)' }} className="rounded-xl border overflow-hidden">
        <button
          type="button"
          onClick={() => setAssetsOpen((v) => !v)}
          style={{ background: 'var(--nova-surface)' }}
          className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left cursor-pointer hover:opacity-90"
        >
          <span className="flex items-center gap-2 text-xs font-medium min-w-0">
            <FolderOpen className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--nova-text-secondary)' }} />
            <span>本地资产同步</span>
            <InfoTooltip content="只读扫描本机工作流与 LoRA，绝不修改任何本机配置" />
          </span>
          <span className="flex items-center gap-2 shrink-0 text-[11px] tabular-nums" style={{ color: 'var(--nova-text-secondary)' }}>
            <span>
              {selectedWorkflows.length}/{workflows.length} 工作流 · {selectedLoras.length}/{loras.length} LoRA
            </span>
            <ChevronDown className={`w-3.5 h-3.5 transition-transform ${assetsOpen ? 'rotate-180' : ''}`} />
          </span>
        </button>

        {assetsOpen ? (
          <div style={{ borderColor: 'var(--nova-border)' }} className="p-3.5 border-t space-y-3">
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
                      style={{ color: 'var(--nova-accent)' }}
                      className="text-[11px] cursor-pointer"
                    >
                      {selectedWorkflows.length === workflows.length ? '清空' : '全选'}
                    </button>
                  ) : null}
                </div>
                {workflows.length === 0 ? (
                  <div className="text-[11px] py-2" style={{ color: 'var(--nova-text-muted)' }}>
                    未发现本地 .json 工作流
                  </div>
                ) : (
                  <div className="max-h-36 overflow-y-auto space-y-1">
                    {workflows.map((wf) => (
                      <label
                        key={wf.relPath}
                        className="flex items-center gap-2 text-xs px-2 py-1 rounded-lg hover:bg-[var(--nova-surface-hover)] cursor-pointer min-w-0"
                      >
                        <input
                          type="checkbox"
                          checked={selectedWorkflows.includes(wf.relPath)}
                          onChange={() => toggleValue(selectedWorkflows, wf.relPath, onChangeSelectedWorkflows)}
                        />
                        <span className="truncate font-mono text-[11px]">{wf.relPath}</span>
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
                      style={{ color: 'var(--nova-accent)' }}
                      className="text-[11px] cursor-pointer"
                    >
                      {selectedLoras.length === loras.length ? '清空' : '全选'}
                    </button>
                  ) : null}
                </div>
                {loras.length === 0 ? (
                  <div className="text-[11px] py-2" style={{ color: 'var(--nova-text-muted)' }}>
                    暂无本地 LoRA 权重
                  </div>
                ) : (
                  <div className="max-h-36 overflow-y-auto space-y-1">
                    {loras.map((lora) => (
                      <label
                        key={lora.relPath}
                        className="flex items-center justify-between gap-2 text-xs px-2 py-1 rounded-lg hover:bg-[var(--nova-surface-hover)] cursor-pointer min-w-0"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <input
                            type="checkbox"
                            checked={selectedLoras.includes(lora.relPath)}
                            onChange={() => toggleValue(selectedLoras, lora.relPath, onChangeSelectedLoras)}
                          />
                          <span className="truncate font-mono text-[11px]">{lora.relPath}</span>
                        </span>
                        <span className="tabular-nums text-[11px] shrink-0" style={{ color: 'var(--nova-text-muted)' }}>
                          {lora.sizeMb} MB
                        </span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {supportsStorageMount ? (
              <div style={{ borderColor: 'var(--nova-border)' }} className="pt-2.5 border-t flex flex-wrap items-center justify-between gap-3">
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
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <Cloud className="w-3.5 h-3.5" style={{ color: 'var(--nova-accent)' }} />
            <span className="text-xs font-semibold">云端直下底模</span>
            <InfoTooltip content="通过云端存储插件将选中底模直下至云端 ComfyUI/models" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {cloudOptions.map((opt) => {
              const checked = selectedCloudAssetIds.includes(opt.id);
              return (
                <label
                  key={opt.id}
                  style={{
                    background: checked ? 'var(--nova-accent-soft)' : 'var(--nova-surface)',
                    borderColor: checked ? 'var(--nova-accent)' : 'var(--nova-border)',
                  }}
                  className="flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs cursor-pointer min-w-0"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleValue(selectedCloudAssetIds, opt.id, onChangeSelectedCloudAssetIds)}
                    />
                    <span className="truncate font-medium">{opt.label}</span>
                  </span>
                  <Badge tone={opt.cached ? 'success' : 'neutral'} className="shrink-0 tabular-nums">
                    {opt.hint}
                  </Badge>
                </label>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
};
