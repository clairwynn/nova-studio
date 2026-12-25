import React from 'react';
import { Loader2, UploadCloud } from 'lucide-react';
import { Badge, Button, InspectorDrawer, Modal } from '@nova/ui';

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
  stopModalOpen,
  onCloseStopModal,
  onStopChoice,
  busy,
  restarting = false,
  tunnelClosePending = false,
}) => {
  const controlLocked = busy || restarting;
  return (
  <>
    <InspectorDrawer
      open={syncDrawerOpen}
      title="热同步 LoRA"
      subtitle="无需重启云端 ComfyUI"
      onClose={onCloseSyncDrawer}
    >
      {candidates.length === 0 ? (
        <div className="text-xs py-8 text-center" style={{ color: 'var(--nova-text-muted)' }}>
          暂无可同步的本地或新炼成 LoRA
        </div>
      ) : (
        <div className="space-y-3">
          <div className="space-y-1.5 max-h-[60vh] overflow-y-auto">
            {candidates.map((item) => (
              <label
                key={item.relPath}
                style={{ borderColor: 'var(--nova-border)' }}
                className="flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs cursor-pointer hover:bg-[var(--nova-surface-hover)]"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <input
                    type="checkbox"
                    checked={pickedLoras.includes(item.relPath)}
                    onChange={() => onToggleLora(item.relPath)}
                  />
                  <span className="truncate font-mono">{item.label}</span>
                </span>
                <Badge tone={item.isNew ? 'accent' : 'neutral'} className="shrink-0 tabular-nums">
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

    <Modal open={stopModalOpen && !tunnelClosePending} title="停止 ComfyUI" onClose={() => { if (!controlLocked) onCloseStopModal(); }}>
      <div className="space-y-4">
        <p className="text-xs leading-relaxed" style={{ color: 'var(--nova-text-secondary)' }}>
          请选择仅关闭本地端口转发（保留云端实例不停卡），或同时关闭并停卡释放云端算力。
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" disabled={controlLocked} onClick={onCloseStopModal}>
            取消
          </Button>
          <Button type="button" variant="secondary" disabled={controlLocked || tunnelClosePending} onClick={() => void onStopChoice(false)}>
            仅关隧道保卡
          </Button>
          <Button type="button" variant="danger" disabled={controlLocked || tunnelClosePending} onClick={() => void onStopChoice(true)}>
            关闭并停卡
          </Button>
        </div>
      </div>
    </Modal>
  </>
  );
};
