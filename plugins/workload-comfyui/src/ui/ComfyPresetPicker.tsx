import React, { useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Badge, Button, Modal } from '@stelaxis/ui';
import type { ComfyPreset } from './comfyTypes.js';

export function ComfyPresetPicker({ presets, presetId, customNodeCount, onSelect, onDelete }: {
  presets: ComfyPreset[]; presetId: string; customNodeCount: number;
  onSelect: (id: string) => void; onDelete: (id: string) => Promise<void | boolean>;
}) {
  const [target, setTarget] = useState<ComfyPreset | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const close = () => { if (!pending.current) setTarget(null); };
  const confirm = async () => {
    if (!target || pending.current) return;
    pending.current = true;
    setBusy(true);
    try { if (await onDelete(target.id) !== false) setTarget(null); }
    finally { pending.current = false; setBusy(false); }
  };
  return (
    <>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        {presets.map((preset) => {
          const selected = preset.id === presetId;
          return (
            <div key={preset.id} className="flex min-w-0 items-center gap-1 rounded-xl border p-1.5" style={{
              background: selected ? 'var(--stelaxis-accent-soft)' : 'var(--stelaxis-surface)',
              borderColor: selected ? 'var(--stelaxis-accent)' : 'var(--stelaxis-border)',
            }}>
              <button type="button" aria-pressed={selected} className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 rounded-lg p-2 text-left" onClick={() => onSelect(preset.id)}>
                <span className="break-words text-sm font-semibold [overflow-wrap:anywhere]">{preset.name}</span>
                <Badge tone={selected ? 'accent' : 'neutral'} className="shrink-0 tabular-nums">
                  {preset.id === 'custom' ? customNodeCount : preset.customNodes.length} 节点
                </Badge>
              </button>
              {!preset.isBuiltin && (
                <Button type="button" variant="ghost" size="sm" aria-label={`删除预设 ${preset.name}`} data-testid={`comfy-delete-preset-${preset.id}`}
                  disabled={busy} onClick={() => setTarget(preset)}><Trash2 className="w-3.5 h-3.5" /></Button>
              )}
            </div>
          );
        })}
      </div>
      <Modal dangerous open={target !== null} title="删除环境预设" closeDisabled={busy} onClose={close}>
        <div className="space-y-4">
          <p className="break-words text-sm">移除「{target?.name}」的配置。运行中的 ComfyUI 与本机文件会保留。</p>
          <div className="flex justify-end gap-2">
            <Button type="button" data-stelaxis-cancel variant="secondary" disabled={busy} onClick={close}>取消</Button>
            <Button type="button" data-stelaxis-confirm data-testid="comfy-confirm-delete-preset" variant="danger" disabled={busy} onClick={() => void confirm()}>
              {busy ? '删除中…' : '删除预设'}
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
