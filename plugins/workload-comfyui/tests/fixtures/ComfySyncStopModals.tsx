import React, { useRef, useState } from 'react';
import { Loader2, UploadCloud } from 'lucide-react';
import { Badge, Button, InspectorDrawer, Modal } from '@stelaxis/ui';

export interface SyncLoraCandidate {
  relPath: string;
  label: string;
  badge: string;
  isNew: boolean;
}

export interface ComfySyncStopModalsProps {
  syncDrawerOpen: boolean;
  onCloseSyncDrawer: () => void;
  candidates: SyncLoraCandidate[];
  pickedLoras: string[];
  onToggleLora: (relPath: string) => void;
  onConfirmSync: () => Promise<void>;
  syncing: boolean;
  stopModalOpen: boolean;
  restartOpen?: boolean; onCloseRestart?: () => void; onConfirmRestart?: () => Promise<void>;
  stopReleaseProtected?: boolean;
  onCloseStopModal: () => void;
  onStopChoice: (stopSession: boolean) => Promise<void>;
  busy: boolean;
  restarting?: boolean;
  tunnelClosePending?: boolean;
}

export const ComfySyncStopModals: React.FC<ComfySyncStopModalsProps> = ({
  syncDrawerOpen,
  onCloseSyncDrawer,
  candidates,
  pickedLoras,
  onToggleLora,
  onConfirmSync,
  syncing,
  stopModalOpen, restartOpen = false, onCloseRestart, onConfirmRestart, stopReleaseProtected = false,
  onCloseStopModal,
  onStopChoice,
  busy,
  restarting = false,
  tunnelClosePending = false,
}) => {
  const [submitting, setSubmitting] = useState(false);
  const controlLocked = busy || restarting || submitting;
  const pending = useRef(false);
  const confirm = async (perform: () => Promise<void>) => {
    if (controlLocked || pending.current) return;
    pending.current = true;
    setSubmitting(true);
    try { await perform(); } finally { pending.current = false; setSubmitting(false); }
  };
  return (
  <>
    <InspectorDrawer
      open={syncDrawerOpen}
      title="热同步 LoRA"
      subtitle="无需重启云端 ComfyUI"
      onClose={onCloseSyncDrawer}
    >
      {candidates.length === 0 ? (
        <div className="text-xs py-8 text-center" style={{ color: 'var(--stelaxis-text-muted)' }}>
          暂无可同步的本地或新炼成 LoRA
        </div>
      ) : (
        <div className="space-y-3">
          <div className="space-y-1.5 max-h-[60vh] overflow-y-auto">
            {candidates.map((item) => (
              <label
                key={item.relPath}
                style={{ borderColor: 'var(--stelaxis-border)' }}
                className="flex min-w-0 flex-wrap items-start justify-between gap-2 rounded-xl border px-3 py-2 text-xs cursor-pointer hover:bg-[var(--stelaxis-surface-hover)]"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <input
                    type="checkbox" className="shrink-0"
                    checked={pickedLoras.includes(item.relPath)}
                    onChange={() => onToggleLora(item.relPath)}
                  />
                  <span className="min-w-0 select-text whitespace-pre-wrap font-mono [overflow-wrap:anywhere]">{item.label}</span>
                </span>
                <Badge tone={item.isNew ? 'accent' : 'neutral'} className="max-w-full whitespace-normal tabular-nums [overflow-wrap:anywhere]">
                  {item.badge}
                </Badge>
              </label>
            ))}
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="secondary" onClick={onCloseSyncDrawer}>
              取消
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={syncing || controlLocked || pickedLoras.length === 0}
              onClick={() => void onConfirmSync()}
            >
              {syncing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <UploadCloud className="w-3.5 h-3.5" />}
              {syncing ? '同步中...' : `同步 (${pickedLoras.length})`}
            </Button>
          </div>
        </div>
      )}
    </InspectorDrawer>

    <Modal dangerous open={restartOpen} title="重启 ComfyUI" closeDisabled={controlLocked} onClose={() => { if (!pending.current) onCloseRestart?.(); }}>
      <div className="space-y-4">
        <p className="text-sm">重启会中断当前绘图任务和连接。云卡会保留，可能继续计费。</p>
        <div className="flex justify-end gap-2">
          <Button type="button" data-stelaxis-cancel variant="secondary" disabled={controlLocked} onClick={() => { if (!pending.current) onCloseRestart?.(); }}>取消</Button>
          <Button type="button" data-stelaxis-confirm variant="danger" disabled={controlLocked || !onConfirmRestart} onClick={() => { if (onConfirmRestart) void confirm(onConfirmRestart); }}>{submitting ? '正在重启…' : '确认重启'}</Button>
        </div>
      </div>
    </Modal>
    <Modal dangerous open={stopModalOpen && !tunnelClosePending} title="停止 ComfyUI" closeDisabled={controlLocked} onClose={() => { if (!controlLocked && !pending.current) onCloseStopModal(); }}>
      <div className="space-y-4">
        <p className="text-xs leading-relaxed" style={{ color: 'var(--stelaxis-text-secondary)' }}>
          关闭本地连接后，云端实例仍会运行并可能继续计费。{stopReleaseProtected ? '这张 G4 云卡会保留。' : '也可同时停卡，未保存的云端文件会丢失。'}
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="secondary" data-stelaxis-cancel disabled={controlLocked} onClick={() => { if (!pending.current) onCloseStopModal(); }}>
            取消
          </Button>
          <Button type="button" variant="secondary" data-stelaxis-confirm data-testid="comfy-confirm-stop-keep" disabled={controlLocked || tunnelClosePending} onClick={() => void confirm(() => onStopChoice(false))}>
            {submitting ? '正在停止…' : '仅关隧道保卡'}
          </Button>
          <Button type="button" variant="danger" data-stelaxis-confirm data-testid="comfy-confirm-stop-release" disabled={controlLocked || tunnelClosePending || stopReleaseProtected} title={stopReleaseProtected ? 'G4 云卡保持连接' : undefined} onClick={() => void confirm(() => onStopChoice(true))}>
            {submitting ? '正在停止…' : '关闭并停卡'}
          </Button>
        </div>
      </div>
    </Modal>
  </>
  );
};
