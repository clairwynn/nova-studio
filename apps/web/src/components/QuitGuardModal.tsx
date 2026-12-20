import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ShieldCheck, Shield } from 'lucide-react';
import type { ComputeSession } from '@nova/plugin-sdk';
import { Badge, Button, Modal } from '@nova/ui';
import { apiFetch } from '../lib/api.js';
import { confirmDesktopQuit, onDesktopQuitRequested, setCloseToTray } from '../lib/desktopBridge.js';
import { useEventStream } from '../lib/eventStream.js';
import { useToast } from '../lib/toast.js';

interface AggregatedSessionsResponse {
  providersCount: number;
  sessions: ComputeSession[];
  errors: { providerId: string; error: string }[];
}

export const QuitGuardModal: React.FC = () => {
  const { toast } = useToast();
  const { subscribe } = useEventStream();
  const [open, setOpen] = useState(false);
  const [billingSessions, setBillingSessions] = useState<ComputeSession[]>([]);
  const [providerErrors, setProviderErrors] = useState<{ providerId: string; error: string }[]>([]);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const checkingRef = useRef(false);

  const syncTraySetting = () => {
    apiFetch<{ scopes: { scope: string; values: Record<string, unknown> }[] }>('/api/core/settings')
      .then((res) => {
        const core = res.scopes.find((s) => s.scope === 'core');
        const closeToTray = core?.values?.closeToTray !== false;
        void setCloseToTray(closeToTray);
      })
      .catch(() => {});
  };

  useEffect(() => {
    syncTraySetting();
    return subscribe((ev) => {
      if (ev.type === 'settings.changed' && ev.scope === 'core') {
        syncTraySetting();
      }
    });
  }, [subscribe]);

  const checkBeforeQuit = async () => {
    if (checkingRef.current) return;
    checkingRef.current = true;
    setCheckError(null);
    setProviderErrors([]);
    try {
      const res = await apiFetch<AggregatedSessionsResponse>('/api/core/compute/sessions?fresh=1');
      if (res.sessions.length > 0 || res.errors.length > 0) {
        setBillingSessions(res.sessions);
        setProviderErrors(res.errors);
        setOpen(true);
        return;
      }
      await confirmDesktopQuit();
    } catch (err) {
      setBillingSessions([]);
      setCheckError(err instanceof Error ? err.message : String(err));
      setOpen(true);
    } finally {
      checkingRef.current = false;
    }
  };

  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | null = null;
    void onDesktopQuitRequested(() => {
      void checkBeforeQuit();
    }).then((unlisten) => {
      if (disposed) {
        unlisten();
      } else {
        cleanup = unlisten;
      }
    });
    return () => {
      disposed = true;
      cleanup?.();
    };
  }, []);

  const handleStopAllAndQuit = async () => {
    setStopping(true);
    try {
      const remaining = [...billingSessions];
      for (const s of billingSessions) {
        await apiFetch('/api/core/compute/stop', {
          method: 'POST',
          body: JSON.stringify({ providerId: s.providerId, session: s }),
        });
        const idx = remaining.findIndex(
          (x) => x.providerId === s.providerId && x.name === s.name && x.accountId === s.accountId,
        );
        if (idx >= 0) remaining.splice(idx, 1);
        setBillingSessions([...remaining]);
      }
      setOpen(false);
      await confirmDesktopQuit();
    } catch (err) {
      toast('error', '停卡失败，已中止退出以防漏卡计费', err instanceof Error ? err.message : String(err));
    } finally {
      setStopping(false);
    }
  };

  const hasQueryFailure = Boolean(checkError) || (billingSessions.length === 0 && providerErrors.length > 0);
  const distinctProviders = new Set(billingSessions.map((s) => s.providerId));

  return (
    <Modal
      open={open}
      title={hasQueryFailure ? '退出前无法核查云端计费状态' : '检测到仍有计费中的云端算力会话'}
      onClose={() => !stopping && setOpen(false)}
      maxWidthClass="max-w-lg"
    >
      <div className="space-y-4">
        {checkError ? (
          <div
            style={{ background: 'rgba(255,59,48,0.1)', color: 'var(--nova-red)' }}
            className="rounded-xl p-3 text-xs flex items-start gap-2.5"
          >
            <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
            <span>
              退出前实时核查云端会话失败（{checkError}）。为防止漏停正在计费的云端实例，请重试核查或确认后再退出。
            </span>
          </div>
        ) : null}

        {providerErrors.length > 0 ? (
          <div
            style={{ background: 'rgba(255,59,48,0.1)', color: 'var(--nova-red)' }}
            className="rounded-xl p-3 text-xs space-y-1"
          >
            <div className="font-semibold flex items-center gap-1.5">
              <AlertTriangle className="w-4 h-4 flex-shrink-0" />
              部分算力插件核查失败：
            </div>
            {providerErrors.map((e) => (
              <div key={e.providerId} className="font-mono text-[11px] break-all">
                · {e.providerId}: {e.error}
              </div>
            ))}
          </div>
        ) : null}

        {billingSessions.length > 0 ? (
          <>
            <div
              style={{ background: 'rgba(255,149,0,0.1)', color: 'var(--nova-amber)' }}
              className="rounded-xl p-3 text-xs flex items-start gap-2.5"
            >
              <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
              <span>
                当前共有 <strong>{billingSessions.length}</strong> 个云端算力会话正在运行并持续计费。已启用独立看门狗的实例退出后仍会按策略自停；其余实例将继续计费。
              </span>
            </div>

            <div className="space-y-2 max-h-52 overflow-y-auto">
              {billingSessions.map((s) => (
                <div
                  key={`${s.providerId}-${s.accountId || ''}-${s.endpoint || s.name}`}
                  style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }}
                  className="rounded-xl px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono font-semibold truncate">{s.name}</span>
                      {distinctProviders.size > 1 ? <Badge tone="neutral">{s.providerId}</Badge> : null}
                    </div>
                    <div className="text-[11px]" style={{ color: 'var(--nova-text-secondary)' }}>
                      {s.gpuName || s.hardware}
                      {s.accountEmail || s.accountId ? ` · ${s.accountEmail || s.accountId}` : ''}
                    </div>
                  </div>
                  {s.watchdogArmed ? (
                    <Badge tone="success">
                      <ShieldCheck className="w-3 h-3" />
                      看门狗已武装
                    </Badge>
                  ) : (
                    <Badge tone="danger">
                      <Shield className="w-3 h-3" />
                      无看门狗
                    </Badge>
                  )}
                </div>
              ))}
            </div>
          </>
        ) : null}

        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <Button variant="secondary" disabled={stopping} onClick={() => setOpen(false)}>
            取消退出
          </Button>
          {hasQueryFailure ? (
            <>
              <Button variant="secondary" disabled={stopping} onClick={() => void checkBeforeQuit()}>
                重试核查
              </Button>
              <Button
                variant="danger"
                disabled={stopping}
                onClick={async () => {
                  setOpen(false);
                  await confirmDesktopQuit();
                }}
              >
                仍要退出
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="secondary"
                disabled={stopping}
                onClick={async () => {
                  setOpen(false);
                  await confirmDesktopQuit();
                }}
              >
                保留会话并退出
              </Button>
              <Button variant="danger" disabled={stopping} onClick={handleStopAllAndQuit}>
                {stopping ? '正在全部释放...' : '全部停卡并退出'}
              </Button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
};
