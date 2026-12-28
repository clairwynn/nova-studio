import React, { useRef, useState } from 'react';
import type { ModelProfile } from '@stelaxis/plugin-sdk';
import { Button, Modal } from '@stelaxis/ui';
import type { UserTrainingPreset } from './wizardTypes.js';

type Target = { kind: 'profile'; item: ModelProfile; engineId: string } | { kind: 'preset'; item: UserTrainingPreset };

export function useTrainingDeletion(
  onDeleteProfile: (profile: ModelProfile, engineId: string) => void | Promise<boolean>,
  onDeletePreset: (preset: UserTrainingPreset) => void | Promise<boolean>,
) {
  const [target, setTarget] = useState<Target | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const close = () => { if (!pending.current) setTarget(null); };
  const confirm = async () => {
    if (!target || pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      const ok = target.kind === 'profile' ? await onDeleteProfile(target.item, target.engineId) : await onDeletePreset(target.item);
      if (ok !== false) setTarget(null);
    } finally { pending.current = false; setBusy(false); }
  };
  const label = target?.kind === 'profile' ? '画像' : '预设';
  return {
    requestProfile: (item: ModelProfile, engineId: string) => setTarget({ kind: 'profile', item, engineId }),
    requestPreset: (item: UserTrainingPreset) => setTarget({ kind: 'preset', item }),
    dialog: (
      <Modal dangerous open={target !== null} title={`删除${label}`} onClose={close} closeDisabled={busy}>
        <div className="space-y-4">
          <p className="break-words text-sm">将删除「{target?.item.name}」。历史任务与已有产物会保留。</p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" data-stelaxis-cancel variant="secondary" disabled={busy} onClick={close}>取消</Button>
            <Button type="button" data-stelaxis-confirm data-testid="trainer-confirm-delete" variant="danger" disabled={busy} onClick={() => void confirm()}>
              {busy ? '删除中…' : `删除${label}`}
            </Button>
          </div>
        </div>
      </Modal>
    ),
  };
}
