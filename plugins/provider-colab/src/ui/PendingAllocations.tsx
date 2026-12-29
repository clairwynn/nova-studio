import React, { useRef, useState } from 'react';
import type { ComputePendingAllocation, PluginClientHost } from '@stelaxis/plugin-sdk';
import { Button, Card, CardContent } from '@stelaxis/ui';
import { ProviderActionDialog } from './ProviderActionDialog.js';

const stateLabels = {
  matched_remote: '已匹配远端会话',
  candidate_remote_found: '发现疑似会话，需再次核对',
  not_seen_remote: '远端暂未列出会话',
  query_failed: '无法读取账号会话',
};
type Report = { items: { record: ComputePendingAllocation; state: keyof typeof stateLabels }[] };
type Action = { id: string; action: 'adopt' | 'confirm_ended' };

export function PendingAllocations({ host, pluginId, records, onRefresh }: {
  host: PluginClientHost; pluginId: string; records: readonly ComputePendingAllocation[]; onRefresh: () => void;
}) {
  const [report, setReport] = useState<Report['items']>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<Action | null>(null);
  const pending = useRef(false);
  async function run(action?: Action) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const route = action ? '/clear' : '/reconcile';
      const result = await host.fetchJson<Report & { ok: boolean; error?: string }>(
        '/api/plugins/' + pluginId + '/pending-allocations' + route,
        { method: 'POST', body: JSON.stringify(action ?? {}) },
      );
      if (action) {
        if (!result.ok) throw new Error(result.error || '无法处理该记录');
        setConfirm(null);
      } else {
        setReport(result.items);
      }
      onRefresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  if (!records.length) return null;
  return (
    <Card elevated style={{ borderColor: 'var(--stelaxis-amber)' }}>
      <CardContent className="space-y-3 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">待核对的开卡申请（{records.length}）</h2>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run()}>查询远端会话</Button>
        </div>
        {records.map((rec) => {
          const state = report.find((item) => item.record.id === rec.id && item.record.updatedAtMs === rec.updatedAtMs)?.state;
          return <div key={rec.id} className="flex flex-wrap items-center justify-between gap-2 border-t py-2 text-xs">
            <div className="min-w-0 space-y-1 break-all">
              <div className="font-medium">{rec.sessionName} · {rec.hardware} · {rec.accountId}</div>
              <div>{state ? stateLabels[state] : rec.detail}</div>
            </div>
            {state === 'matched_remote' && (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirm({ id: rec.id, action: 'adopt' })}>采纳为纳管会话</Button>
            )}
            {state === 'not_seen_remote' && (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirm({ id: rec.id, action: 'confirm_ended' })}>确认已停止</Button>
            )}
          </div>;
        })}
        {error && <p role="alert" className="text-xs" style={{ color: 'var(--stelaxis-amber)' }}>{error}</p>}
        <ProviderActionDialog open={Boolean(confirm)} title={confirm?.action === 'adopt' ? '采纳会话' : '清除待核对记录'}
          confirmLabel="确认" busy={busy} onClose={() => setConfirm(null)} onConfirm={async () => { if (confirm) await run(confirm); }}>
          {confirm?.action === 'adopt' ? '核验通过后将该会话纳入本机台账，保留当前运行状态。'
            : '请先在 Colab 确认会话已停止。清除记录后可重新发起申请。'}
          {error && <p role="alert" className="mt-2 text-xs" style={{ color: 'var(--stelaxis-amber)' }}>{error}</p>}
        </ProviderActionDialog>
      </CardContent>
    </Card>
  );
}
