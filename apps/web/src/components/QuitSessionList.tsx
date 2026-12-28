import { Shield, ShieldCheck } from 'lucide-react';
import type { ComputeSession } from '@stelaxis/plugin-sdk';
import { Badge } from '@stelaxis/ui';
import { getQuitSessionProtection } from './quitGuardSessions.js';

export function renderQuitSessions(billingSessions: readonly ComputeSession[]) {
  const distinctProviders = new Set(billingSessions.map((s) => s.providerId));
  return (
    <div className="space-y-2 max-h-52 overflow-y-auto min-w-0">
      {billingSessions.map((s) => {
        const protection = getQuitSessionProtection(s);
        return (
          <div
            key={`${s.providerId}-${s.accountId || ''}-${s.endpoint || s.name}`}
            style={{ background: 'var(--stelaxis-surface)', border: '1px solid var(--stelaxis-border)' }}
            className="rounded-xl px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs min-w-0"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="font-mono font-semibold min-w-0 [overflow-wrap:anywhere]">{s.name}</span>
                {distinctProviders.size > 1 ? <Badge tone="neutral" className="flex-shrink-0">{s.providerId}</Badge> : null}
              </div>
              <div className="text-xs [overflow-wrap:anywhere] tabular-nums" style={{ color: 'var(--stelaxis-text-secondary)' }}>
                {s.gpuName || s.hardware}{s.accountEmail || s.accountId ? ` · ${s.accountEmail || s.accountId}` : ''}
              </div>
            </div>
            {protection
              ? <Badge tone="warning" className="flex-shrink-0 whitespace-nowrap">{protection}</Badge>
              : s.watchdogArmed
              ? <Badge tone="success" className="flex-shrink-0 whitespace-nowrap"><ShieldCheck className="w-3 h-3" />看门狗已武装</Badge>
              : <Badge tone="danger" className="flex-shrink-0 whitespace-nowrap"><Shield className="w-3 h-3" />无看门狗</Badge>}
          </div>
        );
      })}
    </div>
  );
}
