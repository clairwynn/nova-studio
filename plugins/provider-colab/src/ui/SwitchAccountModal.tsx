import React from 'react';
import { Button, Modal } from '@stelaxis/ui';
import type { SwitchImpactView } from './types.js';

export const SwitchAccountModal: React.FC<{
  impact: SwitchImpactView | null; busy: boolean; onClose: () => void; onConfirm: () => void;
}> = ({ impact, busy, onClose, onConfirm }) => (
  <Modal dangerous open={impact !== null} title="切换账号？" onClose={onClose} closeDisabled={busy}>
    {impact ? (
      <div className="space-y-4">
        <p className="text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>切换活跃账号至 <strong>{impact.targetAccount.email}</strong></p>
        {impact.closingTunnels.length > 0 ? (
          <div style={{ background: 'rgba(255,149,0,0.09)', color: 'var(--stelaxis-amber)' }} className="rounded-xl p-3 text-xs">将关闭 {impact.closingTunnels.length} 条活跃隧道</div>
        ) : null}
        {impact.runningOnOutgoing.length > 0 ? (
          <div style={{ background: 'var(--stelaxis-surface)', border: '1px solid var(--stelaxis-border)' }} className="rounded-xl p-3 text-xs space-y-1">
            <div className="font-semibold">原账号仍有 {impact.runningOnOutgoing.length} 张云卡运行中：</div>
            {impact.runningOnOutgoing.map((s) => (
              <div key={s.name} className="font-mono text-[11px]">· {s.name}（{s.gpuName || s.hardware} · {s.watchdogArmed ? '看门狗已启用' : '无看门狗'}）</div>
            ))}
          </div>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button type="button" data-stelaxis-cancel variant="secondary" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="button" data-stelaxis-confirm variant="primary" disabled={busy} onClick={onConfirm}>{busy ? '切换中...' : '确认切换'}</Button>
        </div>
      </div>
    ) : null}
  </Modal>
);
