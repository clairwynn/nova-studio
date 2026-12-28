import React, { useLayoutEffect, useState } from 'react';
import { Button } from './components.js';
import { Modal } from './overlays.js';

/** Compare only user-editable fields. Pass presence flags for secret inputs. */
export function useDraftGuard(open: boolean, fields: readonly unknown[], close: () => void, busy = false) {
  const value = open ? JSON.stringify(fields) : null;
  const [original, keep] = useState(value);
  const [confirming, confirm] = useState(false);
  const dirty = open && original !== null && value !== original;
  useLayoutEffect(() => {
    if (!open) { keep(null); confirm(false); }
    else if (original === null) keep(value);
    else if (!dirty) confirm(false);
  }, [open, original, dirty, value]);

  function requestClose() {
    if (busy) return;
    if (dirty) confirm(true);
    else close();
  }
  const cancel = () => confirm(false);
  const prompt = dirty ? <>
    <span hidden data-stelaxis-unsaved="true" />
    <Modal open={confirming} title="放弃未保存的修改？" dangerous onClose={cancel} closeDisabled={busy}>
      <p className="text-sm">关闭后将丢弃本次编辑的内容。</p>
      <div className="flex gap-2 justify-end mt-5">
        <Button disabled={busy} data-stelaxis-cancel onClick={cancel}>继续编辑</Button>
        <Button disabled={busy} variant="danger" onClick={() => { cancel(); close(); }}>放弃修改</Button>
      </div>
    </Modal>
  </> : null;
  return { requestClose, prompt, dirty };
}
