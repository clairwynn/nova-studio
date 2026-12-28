import React from 'react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import { Button, Modal } from '@stelaxis/ui';
import type { TrainerDraft } from './trainerDraft.js';
import type { WorkflowQueueItem } from './types.js';

export function WorkflowDraftSummary({ source, blocked, host }: { source: TrainerDraft; blocked: boolean; host: PluginClientHost }) {
  const profileId = String(source.draft.profileId || source.draft.recipeId || '');
  const ids = [source.draft.engineId, profileId].filter(Boolean);
  return (
    <div className="space-y-2 text-sm" data-testid="workflow-trainer-draft">
      {blocked ? <p style={{ color: 'var(--stelaxis-amber)' }}>训练引擎暂不可用。启用后可继续入队。</p> : (
        <p className="[overflow-wrap:anywhere]">
          {[source.engineLabel || '已选训练引擎', source.profileLabel || '已选训练方案', source.draft.hardware || '默认显卡'].join(' · ')}
        </p>
      )}
      <details className="text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>
        <summary className="cursor-pointer">配置编号</summary>
        <div className="mt-2 flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 font-mono [overflow-wrap:anywhere]">{ids.map((id, index) => <div key={`${index}:${id}`}>{id}</div>)}</div>
          <Button type="button" variant="ghost" size="sm" onClick={() => {
            void navigator.clipboard?.writeText(ids.join('\n')).then(() => host.toast('success', '已复制配置编号'))
              .catch(() => host.toast('error', '无法复制配置编号'));
          }}>复制编号</Button>
        </div>
      </details>
    </div>
  );
}

export function WorkflowCancelDialog({ item, busy, onClose, onConfirm }: {
  item: WorkflowQueueItem | null; busy: boolean; onClose: () => void; onConfirm: (item: WorkflowQueueItem) => Promise<void>;
}) {
  return (
    <Modal dangerous open={item !== null} title="取消队列任务" closeDisabled={busy} onClose={onClose}>
      {item && <div className="space-y-4">
        <p className="break-words text-sm [overflow-wrap:anywhere]">{['running', 'dispatching', 'cancelling'].includes(item.status)
          ? <>停止「{item.title}」的训练。云卡会保留，可能继续计费。未保存的进度可能丢失。</>
          : <>「{item.title}」将退出队列。若训练已开始，进程会停止，云卡可能继续计费。</>}</p>
        {item.pendingDispatchKey&&item.status==='paused'&&<p className="text-sm">
          请先在训练页核实任务未被受理，再确认取消。已受理的任务需要从训练页停止。</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" data-stelaxis-cancel variant="secondary" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="button" data-stelaxis-confirm data-testid="workflow-confirm-cancel" variant="danger" disabled={busy} onClick={() => void onConfirm(item)}>{item.pendingDispatchKey&&item.status==='paused'?'已核实，取消任务':'确认取消任务'}</Button>
        </div>
      </div>}
    </Modal>
  );
}
