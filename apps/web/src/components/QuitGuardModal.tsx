import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ShieldCheck, Shield } from 'lucide-react';
import type { ComputeSession } from '@nova/plugin-sdk';
import { Badge, Button, Modal } from '@nova/ui';
import { apiFetch } from '../lib/api.js';
import {
  cancelDesktopQuit, confirmDesktopQuit, getDesktopQuitRequest, onDesktopQuitRequested,
  setCloseToTray, validateDesktopQuitRequest,
} from '../lib/desktopBridge.js';
import { useEventStream } from '../lib/eventStream.js';
import { useToast } from '../lib/toast.js';
import { createQuitGuardController, type QuitGuardState } from './quitGuardCheck.js';
import { getQuitSessionProtection, recheckQuitStopTargets } from './quitGuardSessions.js';

export const QuitGuardModal: React.FC<{ onActiveChange?: (active: boolean) => void }> = ({ onActiveChange } = {}) => {
  const { toast } = useToast();
  const { subscribe } = useEventStream();
  const [open, setOpen] = useState(false);
  const [billingSessions, setBillingSessions] = useState<ComputeSession[]>([]);
  const [providerErrors, setProviderErrors] = useState<{ providerId: string; error: string }[]>([]);
  const [activeRunsCount, setActiveRunsCount] = useState<number | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [sessionsIncomplete, setSessionsIncomplete] = useState(false);
  const [checking, setChecking] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [promptEpoch, setPromptEpoch] = useState<number | null>(null);
  const [stopping, setStopping] = useState(false);
  const [requestExpired, setRequestExpired] = useState(false);
  const stoppingRef = useRef(false);
  const stoppedSessions = useRef<{ requestId: string | null; sessions: ComputeSession[] }>({ requestId: null, sessions: [] });
  const controllerRef = useRef<ReturnType<typeof createQuitGuardController> | null>(null);

  const clearPromptView = () => {
    setBillingSessions([]);
    setProviderErrors([]);
    setActiveRunsCount(null);
    setCheckError(null);
    setSessionsIncomplete(false);
    setPromptEpoch(null);
  };

  const [controller] = useState(() =>
    createQuitGuardController({
      fetchJson: apiFetch,
      confirmQuit: confirmDesktopQuit,
      onDesktopQuitRequested: (handler) =>
        onDesktopQuitRequested(() => {
          if (!stoppingRef.current) {
            setRequestExpired(false);
            handler();
          }
        }),
      onCheckStart: () => {
        clearPromptView();
        setChecking(true);
      },
      onPrompt: (state) => {
        setChecking(false);
        setConfirming(false);
        setBillingSessions(state.billingSessions);
        setProviderErrors(state.providerErrors);
        setActiveRunsCount(state.activeRunsCount);
        setCheckError(state.checkError);
        setSessionsIncomplete(Boolean(state.sessionsIncomplete));
        setPromptEpoch(controllerRef.current?.getPromptEpoch() ?? null);
        setOpen(true);
      },
      onConfirmStart: () => {
        setConfirming(true);
        setChecking(false);
        clearPromptView();
        setOpen(false);
      },
      onConfirmEnd: () => setConfirming(false),
      onClose: () => {
        if (!controllerRef.current?.isConfirming()) void cancelDesktopQuit();
        setOpen(false);
        setChecking(false);
        clearPromptView();
      },
    }),
  );
  controllerRef.current = controller;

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
      if (ev.type === 'settings.changed' && ev.scope === 'core') syncTraySetting();
    });
  }, [subscribe]);

  useEffect(() => {
    const unmount = controller.mount();
    return () => {
      unmount();
      setOpen(false);
      setChecking(false);
      setConfirming(false);
      clearPromptView();
    };
  }, [controller]);

  const activeCbRef = useRef(onActiveChange);
  activeCbRef.current = onActiveChange;
  const quitActive = open || checking || confirming || stopping;
  useEffect(() => {
    activeCbRef.current?.(quitActive);
    return () => { activeCbRef.current?.(false); };
  }, [quitActive]);

  const handleRetryCheck = () => {
    if (stoppingRef.current || controller.isChecking() || controller.isConfirming() || controller.isConfirmed()) return;
    void controller.checkBeforeQuit().then((res) => {
      if (res?.action === 'quit') setOpen(false);
    });
  };

  const handleExplicitQuit = async () => {
    if (stoppingRef.current || promptEpoch === null || !controller.isActionable(promptEpoch)) return;
    try {
      await controller.confirmExplicitQuit();
    } catch (err) {
      toast('error', '退出确认失败，请重试', err instanceof Error ? err.message : String(err));
    }
  };

  const handleStopAllAndQuit = async () => {
    if (stoppingRef.current || promptEpoch === null || !controller.isActionable(promptEpoch)) return;
    const current = controller.getLatestPromptState(promptEpoch);
    if (!current?.billingSessions.length || current.sessionsIncomplete || current.billingSessions.some(getQuitSessionProtection)) return;
    const requestId = getDesktopQuitRequest();
    stoppingRef.current = true;
    setStopping(true);
    let stoppedAll = false;
    try {
      if (stoppedSessions.current.requestId !== requestId) stoppedSessions.current = { requestId, sessions: [] };
      const acknowledged = stoppedSessions.current.sessions;
      let remaining = current.billingSessions;
      const stillAuthorized = async (state: QuitGuardState): Promise<boolean> => {
        const authorized = await validateDesktopQuitRequest(requestId);
        if (!controller.isActionable(promptEpoch)) return false;
        if (!authorized) {
          setRequestExpired(true);
          controller.reviewStopPrompt(promptEpoch, {
            ...state,
            checkError: '退出请求已失效。请从窗口或托盘重新发起退出。',
          });
        }
        return authorized;
      };
      do {
        const review = await recheckQuitStopTargets(apiFetch, { ...current, billingSessions: remaining }, acknowledged);
        if (!controller.isActionable(promptEpoch) || !await stillAuthorized(review.state)) return;
        if (!review.targets) {
          controller.reviewStopPrompt(promptEpoch, review.state);
          return;
        }
        const [next, ...rest] = review.targets;
        if (!next) break;
        await apiFetch('/api/core/compute/stop', {
          method: 'POST',
          body: JSON.stringify({ providerId: next.providerId, session: next }),
        });
        acknowledged.push(next);
        remaining = rest;
        if (!controller.syncRemainingBillingSessions(promptEpoch, remaining)) return;
        setBillingSessions(remaining);
      } while (remaining.length > 0);
      if (!await stillAuthorized({ ...current, billingSessions: [] })) return;
      stoppedAll = true;
      await controller.confirmExplicitQuit();
    } catch (err) {
      if (!stoppedAll && err instanceof Error && 'status' in err && err.status === 409
        && 'code' in err && err.code === 'compute_session_changed') {
        const latest = controller.getLatestPromptState(promptEpoch);
        if (latest) controller.reviewStopPrompt(promptEpoch, { ...latest, checkError: '会话身份核对失败，已暂停停卡' });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      toast('error', stoppedAll ? '退出确认失败，请重试' : '停卡失败，已中止退出以防漏卡计费', msg);
    } finally {
      stoppingRef.current = false;
      setStopping(false);
    }
  };

  const hasBillingSessions = billingSessions.length > 0;
  const hasActiveRuns = activeRunsCount !== null && activeRunsCount > 0;
  const hasQueryFailure = sessionsIncomplete || Boolean(checkError) || activeRunsCount === null || providerErrors.length > 0;
  const actionDisabled = stopping || checking || confirming;
  const distinctProviders = new Set(billingSessions.map((s) => s.providerId));
  const modalTitle = checking
    ? '正在核查运行与云端状态...'
    : hasBillingSessions
      ? '检测到仍有计费中的云端算力会话'
      : hasQueryFailure
        ? '退出前无法核查运行与计费状态'
        : '检测到仍有活跃任务尚未结束';

  return (
    <Modal
      dangerous
      open={open}
      title={modalTitle}
      closeDisabled={stopping || confirming}
      onClose={() => !stopping && !stoppingRef.current && !confirming && !controller.isConfirming() && controller.cancelQuit()}
      maxWidthClass="max-w-lg"
    >
      <div className="space-y-3.5 min-w-0">
        {checking ? (
          <div style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)', color: 'var(--nova-text-secondary)' }} className="rounded-xl p-3 text-xs leading-relaxed">
            正在重新核查活跃任务与云端会话，完成后可执行操作。
          </div>
        ) : (
          <>
            {checkError ? (
              <div style={{ background: 'color-mix(in srgb, var(--nova-red) 9%, var(--nova-surface))', color: 'var(--nova-red)' }} className="rounded-xl p-3 text-xs flex items-start gap-2.5 min-w-0">
                <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
                <span className="min-w-0 break-words leading-relaxed">{checkError}{requestExpired ? null : "。请重试核查，或确认风险后再退出。"}</span>
              </div>
            ) : null}

            {providerErrors.length > 0 ? (
              <div style={{ background: 'color-mix(in srgb, var(--nova-red) 9%, var(--nova-surface))', color: 'var(--nova-red)' }} className="rounded-xl p-3 text-xs space-y-1 min-w-0">
                <div className="font-semibold flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 flex-shrink-0" />部分算力插件核查失败
                </div>
                {providerErrors.map((e) => (
                  <div key={e.providerId} className="font-mono text-[11px] break-all">· {e.providerId}: {e.error}</div>
                ))}
              </div>
            ) : null}

            {sessionsIncomplete ? (
              <p className="text-xs leading-relaxed" style={{ color: 'var(--nova-text-secondary)' }}>退出会保留云端会话，部分会话可能继续计费。</p>
            ) : null}

            {hasActiveRuns ? (
              <div style={{ background: 'color-mix(in srgb, var(--nova-amber) 9%, var(--nova-surface))', color: 'var(--nova-amber)' }} className="rounded-xl p-3 text-xs flex items-start gap-2.5 min-w-0">
                <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
                <span className="min-w-0 leading-relaxed">仍有 <strong className="tabular-nums">{activeRunsCount}</strong> 个活跃任务（含预检、下载或运行），退出可能中断流程。</span>
              </div>
            ) : null}

            {hasBillingSessions ? (
              <>
                <div style={{ background: 'color-mix(in srgb, var(--nova-amber) 9%, var(--nova-surface))', color: 'var(--nova-amber)' }} className="rounded-xl p-3 text-xs flex items-start gap-2.5 min-w-0">
                  <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
                  <span className="min-w-0 leading-relaxed">仍有 <strong className="tabular-nums">{billingSessions.length}</strong> 个会话计费中。已武装看门狗的实例会按策略自停，其余继续计费。</span>
                </div>
                <div className="space-y-2 max-h-52 overflow-y-auto min-w-0">
                  {billingSessions.map((s) => {
                    const protection = getQuitSessionProtection(s);
                    return (
                      <div
                        key={`${s.providerId}-${s.accountId || ''}-${s.endpoint || s.name}`}
                        style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }}
                        className="rounded-xl px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs min-w-0"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="font-mono font-semibold min-w-0 [overflow-wrap:anywhere]">{s.name}</span>
                            {distinctProviders.size > 1 ? <Badge tone="neutral" className="flex-shrink-0">{s.providerId}</Badge> : null}
                          </div>
                          <div className="text-xs [overflow-wrap:anywhere] tabular-nums" style={{ color: 'var(--nova-text-secondary)' }}>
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
              </>
            ) : null}
          </>
        )}

        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <Button data-nova-cancel variant="secondary" disabled={stopping || confirming} onClick={() => controller.cancelQuit()}>取消退出</Button>
          {checking || confirming || requestExpired ? null : hasBillingSessions ? (
            <>
              {hasQueryFailure ? <Button variant="secondary" disabled={actionDisabled} onClick={handleRetryCheck}>重试核查</Button> : null}
              <Button variant="secondary" disabled={actionDisabled} onClick={handleExplicitQuit}>保留会话并退出</Button>
              {sessionsIncomplete || billingSessions.some(getQuitSessionProtection) ? null : (
                <Button variant="danger" disabled={actionDisabled} onClick={handleStopAllAndQuit}>{stopping ? '正在全部释放...' : '全部停卡并退出'}</Button>
              )}
            </>
          ) : hasQueryFailure ? (
            <>
              <Button variant="secondary" disabled={actionDisabled} onClick={handleRetryCheck}>重试核查</Button>
              <Button variant="danger" disabled={actionDisabled} onClick={handleExplicitQuit}>仍要退出</Button>
            </>
          ) : (
            <Button variant="danger" disabled={actionDisabled} onClick={handleExplicitQuit}>仍要退出</Button>
          )}
        </div>
      </div>
    </Modal>
  );
};
