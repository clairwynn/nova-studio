import React, { useEffect, useState } from 'react';
import { Badge, Button, Card, CardContent } from '@stelaxis/ui';
import type { ActiveProvisionView } from './types.js';

const stages: Record<string, string> = {
  patching: '补丁检查', allocating: '申请分配', queued: '等待重试', allocated: '分配完成',
  probing: '硬件探测', ready: '会话就绪', retrying: '准备重试', warning: '核对申请', info: '申请中',
};

export function ProvisionCards({ items, disabled, onCancel }: {
  items: readonly ActiveProvisionView[]; disabled: boolean; onCancel: (item: ActiveProvisionView) => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!items.length) return;
    const timer = setTimeout(() => setNow(Date.now()), 1000);
    return () => clearTimeout(timer);
  }, [items.length, now]);

  return <>{items.map((item) => (
    <Card key={item.id} elevated style={{ borderColor: 'var(--stelaxis-accent)' }}>
      <CardContent className="flex flex-wrap items-start justify-between gap-3 py-3">
        <div className="min-w-0 space-y-1 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="warning">{stages[item.stage] || '申请中'}</Badge>
            <span className="font-semibold">{item.hardware} · {item.sessionName}（{item.attempt}/{item.maxAttempts}）</span>
            <span>{Math.max(0, Math.round((now - item.startedAt) / 1000))} 秒</span>
          </div>
          <div>{item.message}</div>
          {item.accountEmail && <div>{item.accountEmail}</div>}
          {item.attemptedAccounts && item.attemptedAccounts.length > 1 && <div>账号顺序 {item.attemptedAccounts.join(' → ')}</div>}
          {item.fallbackFrom && <div>已切至所选备档，原档 {item.fallbackFrom}</div>}
          {item.lastError && <div>上次结果 {item.lastError}</div>}
          {item.nextRetryAtMs && <div>{Math.max(0, Math.ceil((item.nextRetryAtMs - now) / 1000))} 秒后重试</div>}
        </div>
        <Button variant="danger" size="sm" disabled={disabled} onClick={() => onCancel(item)}>取消开卡</Button>
      </CardContent>
    </Card>
  ))}</>;
}
