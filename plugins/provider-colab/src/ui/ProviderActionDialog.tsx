import React, { useRef, useState } from 'react';
import { Button, Modal } from '@stelaxis/ui';

export function ProviderActionDialog({
  open, title, children, confirmLabel, testId, busy = false, onClose, onConfirm,
}: {
  open: boolean; title: string; children: React.ReactNode; confirmLabel: string; testId?: string;
  busy?: boolean; onClose: () => void; onConfirm: () => Promise<void>;
}) {
  const lock = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const blocked = submitting || busy;
  const close = () => { if (!lock.current && !busy) onClose(); };
  const confirm = async () => {
    if (!open || busy || lock.current) return;
    lock.current = true;
    setSubmitting(true);
    try { await onConfirm(); } finally { lock.current = false; setSubmitting(false); }
  };
  return (
    <Modal dangerous open={open} title={title} onClose={close} closeDisabled={blocked}>
      <div className="space-y-4">
        <div className="break-words text-sm" style={{ color: 'var(--stelaxis-text-secondary)' }}>{children}</div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" data-stelaxis-cancel variant="secondary" disabled={blocked} onClick={close}>取消</Button>
          <Button type="button" data-stelaxis-confirm data-testid={testId} variant="danger" disabled={blocked} onClick={() => void confirm()}>
            {submitting ? '处理中…' : confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
