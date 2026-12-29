import React, { type ReactElement, type ReactNode } from 'react';
import type { ComputeSession } from '@stelaxis/plugin-sdk';
import { Button, Modal } from '@stelaxis/ui';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AggregatedSessionsResponse, CoreHealthResponse } from '../src/components/quitGuardCheck.js';

interface EffectSlot { deps: readonly unknown[] | undefined; cleanup: (() => void) | undefined }
interface ButtonInfo { label: string; disabled: boolean; onClick?: () => unknown }
interface ModalProps { open: boolean; title: string; onClose: () => void; children?: ReactNode }
interface HarnessState {
  states: unknown[];
  effects: EffectSlot[];
  pending: { slot: EffectSlot; fn: () => void | (() => void) }[];
  hookIdx: number;
  effectIdx: number;
  quitHandler: (() => void) | null;
  stopTargets: string[];
  stopCalls: { providerId: string; name: string }[];
  confirmCalls: number;
  sessionCalls: number;
  nativeAuthorized: boolean;
  healthCalls: number;
  toasts: { kind: string; title: string; detail?: string }[];
  onSessions: (call: number, signal?: AbortSignal | null) => Promise<AggregatedSessionsResponse> | AggregatedSessionsResponse;
  onHealth: (call: number) => Promise<CoreHealthResponse> | CoreHealthResponse;
  onStop: (session: ComputeSession) => Promise<void> | void;
  onConfirm: () => Promise<void> | void;
}

const sessionOf = (name: string, providerId = 'fixture'): ComputeSession => ({
  id: `sess-${name}`, providerId, name, hardware: 'T4', gpuName: 'Tesla T4', status: 'running', watchdogArmed: false,
  accountId: 'test-account', endpoint: `test-endpoint-${name}`, startedAt: '2026-12-26T12:00:00.000Z',
});
const emptySessions = (): AggregatedSessionsResponse => ({ providersCount: 1, complete: true, sessions: [], errors: [] });
const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  return { promise: new Promise<T>((res) => { resolve = res; }), resolve };
};
const flush = async (): Promise<void> => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };

const harness = vi.hoisted(() => {
  const fresh = (): HarnessState => ({
    states: [], effects: [], pending: [], hookIdx: 0, effectIdx: 0, quitHandler: null,
    stopTargets: [], stopCalls: [], confirmCalls: 0, sessionCalls: 0, healthCalls: 0, nativeAuthorized: true, toasts: [],
    onSessions: () => ({ providersCount: 1, complete: true, sessions: [], errors: [] }),
    onHealth: () => ({ ok: true, runsActive: 0 }),
    onStop: () => undefined,
    onConfirm: () => undefined,
  });
  return { current: fresh(), reset: () => fresh() };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const h = harness.current;
      const idx = h.hookIdx++;
      if (idx >= h.states.length) h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)): void => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const h = harness.current;
      const idx = h.hookIdx++;
      if (idx >= h.states.length) h.states[idx] = { current: initial };
      return h.states[idx] as { current: T };
    },
    useEffect(fn: () => void | (() => void), deps?: readonly unknown[]): void {
      const h = harness.current;
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((dep, i) => !Object.is(dep, prev.deps?.[i]));
      if (changed) {
        const slot: EffectSlot = { deps, cleanup: prev?.cleanup };
        h.effects[idx] = slot;
        h.pending.push({ slot, fn });
      }
    },
  };
});

vi.mock('../src/lib/api.js', () => ({
  apiFetch: async (url: string, init?: RequestInit): Promise<unknown> => {
    const h = harness.current;
    if (url === '/api/core/settings') return { scopes: [] };
    if (url === '/api/core/compute/sessions?fresh=1') return h.onSessions(++h.sessionCalls, init?.signal);
    if (url === '/api/core/health') return h.onHealth(++h.healthCalls);
    if (url === '/api/core/compute/stop') {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { providerId: string; session: ComputeSession };
      h.stopTargets.push(payload.session.name);
      h.stopCalls.push({ providerId: payload.providerId, name: payload.session.name });
      await h.onStop(payload.session);
      return {};
    }
    throw new Error(`Unexpected mocked apiFetch URL: ${url}`);
  },
}));

vi.mock('../src/lib/desktopBridge.js', () => ({
  setCloseToTray: async (): Promise<void> => undefined,
  cancelDesktopQuit: async (): Promise<void> => undefined,
  getDesktopQuitRequest: () => 'test-request',
  validateDesktopQuitRequest: async () => harness.current.nativeAuthorized,
  onDesktopQuitRequested: async (handler: () => void): Promise<() => void> => {
    harness.current.quitHandler = handler;
    return () => { if (harness.current.quitHandler === handler) harness.current.quitHandler = null; };
  },
  confirmDesktopQuit: async (): Promise<void> => {
    harness.current.confirmCalls += 1;
    await harness.current.onConfirm();
  },
}));

vi.mock('../src/lib/eventStream.js', () => ({ useEventStream: () => ({ subscribe: () => () => undefined }) }));
vi.mock('../src/lib/toast.js', () => ({
  useToast: () => ({ toast: (kind: string, title: string, detail?: string) => { harness.current.toasts.push({ kind, title, detail }); } }),
}));

import { QuitGuardModal } from '../src/components/QuitGuardModal.js';

const textOf = (node: ReactNode): string => {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return React.isValidElement<{ children?: ReactNode }>(node) ? textOf(node.props.children) : '';
};

const collectButtons = (node: ReactNode, out: ButtonInfo[]): void => {
  if (Array.isArray(node)) { node.forEach((child) => collectButtons(child, out)); return; }
  if (!React.isValidElement<{ children?: ReactNode; disabled?: boolean; onClick?: () => unknown }>(node)) return;
  if (node.type === Button) out.push({ label: textOf(node.props.children), disabled: Boolean(node.props.disabled), onClick: node.props.onClick });
  collectButtons(node.props.children, out);
};

const renderModal = () => {
  const h = harness.current;
  [h.hookIdx, h.effectIdx, h.pending] = [0, 0, []];
  const tree = QuitGuardModal({}) as ReactElement<ModalProps>;
  expect(tree.type).toBe(Modal);
  const toRun = h.pending;
  h.pending = [];
  for (const item of toRun) {
    item.slot.cleanup?.();
    const cleanup = item.fn();
    item.slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
  }
  const open = Boolean(tree.props.open);
  const buttons: ButtonInfo[] = [];
  if (open) collectButtons(tree.props.children, buttons);
  return {
    open, title: tree.props.title, onClose: tree.props.onClose,
    text: open ? textOf(tree.props.children) : '',
    buttons, enabledButton: (label: string) => buttons.find((b) => b.label === label && !b.disabled),
  };
};

const mountAndPrompt = async () => {
  renderModal(); await flush();
  harness.current.quitHandler?.(); await flush();
  return renderModal();
};

const unmountModal = (): void => {
  for (const slot of harness.current.effects) { slot.cleanup?.(); slot.cleanup = undefined; }
};

describe('QuitGuardModal stale session protection and stop target isolation', () => {
  beforeEach(() => { harness.current = harness.reset(); });
  afterEach(() => { unmountModal(); vi.useRealTimers(); });

  it('window 1 (checking): shows checking title, hides stale stop, and blocks captured old onClick', async () => {
    const h = harness.current;
    const retryGate = deferred<AggregatedSessionsResponse>();
    h.onSessions = (call) => call === 1
      ? { complete: true, sessions: [sessionOf('old-A')], errors: [{ providerId: 'other', error: 'offline' }] }
      : retryGate.promise;
    const first = await mountAndPrompt();
    const oldStop = first.enabledButton('全部停卡并退出')?.onClick;
    const retry = first.enabledButton('重试核查')?.onClick;
    expect(first.open).toBe(true);
    expect([typeof oldStop, typeof retry]).toEqual(['function', 'function']);

    retry!();
    await oldStop!();
    await flush();
    const checking = renderModal();
    expect(checking.open).toBe(true);
    expect(checking.title).toContain('正在核查');
    expect(checking.title).not.toContain('活跃任务');
    expect(checking.title).not.toContain('计费中的云端算力会话');
    expect(checking.text).not.toContain('old-A');
    expect(checking.enabledButton('全部停卡并退出')).toBeUndefined();
    expect(checking.enabledButton('重试核查')).toBeUndefined();
    expect(checking.enabledButton('保留会话并退出')).toBeUndefined();
    expect(checking.enabledButton('取消退出')).toBeDefined();

    await oldStop!();
    await flush();
    expect([h.sessionCalls, h.stopTargets, h.confirmCalls]).toEqual([2, [], 0]);
    checking.enabledButton('取消退出')!.onClick!();
    retryGate.resolve(emptySessions());
    await flush();
    expect([renderModal().open, h.stopTargets, h.confirmCalls]).toEqual([false, [], 0]);
  });

  it('window 2 (confirming): closes modal during pending auto-confirm and blocks old stop closure', async () => {
    const h = harness.current;
    const [retryGate, quitGate] = [deferred<AggregatedSessionsResponse>(), deferred<void>()];
    h.onSessions = (call) => call === 1
      ? { complete: true, sessions: [sessionOf('old-A')], errors: [{ providerId: 'other', error: 'offline' }] }
      : retryGate.promise;
    h.onConfirm = () => quitGate.promise;
    const first = await mountAndPrompt();
    const oldStop = first.enabledButton('全部停卡并退出')!.onClick!;
    const oldKeep = first.enabledButton('保留会话并退出')!.onClick!;
    first.enabledButton('重试核查')!.onClick!(); await flush();

    retryGate.resolve(emptySessions()); await flush();
    const confirming = renderModal();
    expect(confirming.open).toBe(false);
    expect(confirming.enabledButton('全部停卡并退出')).toBeUndefined();
    confirming.onClose();
    await oldStop(); await oldKeep(); await flush();
    expect([h.stopTargets, h.confirmCalls]).toEqual([[], 1]);
    quitGate.resolve(); await flush();
    expect([h.stopTargets, h.confirmCalls]).toEqual([[], 1]);
  });

  it('A -> B switch: rejects stale A closures and stops only fresh-B once before confirming quit once', async () => {
    const h = harness.current;
    h.onSessions = (call) => call === 1
      ? { complete: true, sessions: [sessionOf('old-A', 'prov-a')], errors: [{ providerId: 'other', error: 'offline' }] }
      : { complete: true, sessions: [sessionOf('fresh-B', 'prov-b')], errors: [] };
    const viewA = await mountAndPrompt();
    const oldStopA = viewA.enabledButton('全部停卡并退出')!.onClick!;
    const oldKeepA = viewA.enabledButton('保留会话并退出')!.onClick!;
    viewA.enabledButton('重试核查')!.onClick!(); await flush();

    const viewB = renderModal();
    expect(viewB.open).toBe(true);
    expect(viewB.text).toContain('fresh-B');
    expect(viewB.text).not.toContain('old-A');
    await oldStopA(); await oldKeepA(); await flush();
    expect([h.stopTargets, h.confirmCalls]).toEqual([[], 0]);

    await viewB.enabledButton('全部停卡并退出')!.onClick!(); await flush();
    expect(h.stopCalls).toEqual([{ providerId: 'prov-b', name: 'fresh-B' }]);
    expect([h.stopTargets, h.confirmCalls]).toEqual([['fresh-B'], 1]);
  });

  it('double click: synchronous double-click on fresh-B sends only one simulated stop', async () => {
    const h = harness.current;
    const stopGate = deferred<void>();
    h.onSessions = () => ({ complete: true, sessions: [sessionOf('fresh-B', 'prov-b')], errors: [] });
    h.onStop = () => stopGate.promise;
    const view = await mountAndPrompt();
    const stopClick = view.enabledButton('全部停卡并退出')!.onClick!;
    const [firstClick, secondClick] = [stopClick(), stopClick()];
    await flush();
    expect([h.stopTargets, h.confirmCalls]).toEqual([['fresh-B'], 0]);
    stopGate.resolve();
    await Promise.all([firstClick, secondClick]); await flush();
    expect([h.stopTargets, h.confirmCalls]).toEqual([['fresh-B'], 1]);
  });

  it.each(['expired', 'changed', 'provider-timeout', 'new-g4'] as const)(
    'posts no stop when the pre-stop review reports %s', async (mode) => {
      const h = harness.current;
      const original = sessionOf('selected');
      const secondQuery = deferred<AggregatedSessionsResponse>();
      h.onSessions = (call) => call === 1 ? { complete: true, sessions: [original], errors: [] } : secondQuery.promise;
      const initial = await mountAndPrompt();
      const stop = initial.enabledButton('全部停卡并退出')!.onClick!();
      await flush();
      expect([h.sessionCalls, h.stopTargets, h.confirmCalls]).toEqual([2, [], 0]);
      if (mode === 'expired') h.nativeAuthorized = false;
      const replacement = mode === 'changed' ? sessionOf('different') : mode === 'new-g4'
        ? { ...original, hardware: 'GPU', gpuName: 'NVIDIA RTX PRO 6000 Blackwell' } : original;
      const errors = mode === 'provider-timeout' ? [{ providerId: 'other', error: '查询超时' }] : [];
      secondQuery.resolve({ complete: true, sessions: [replacement], errors });
      await stop; await flush();
      const refreshed = renderModal();
      expect([refreshed.open, h.stopTargets, h.confirmCalls]).toEqual([true, [], 0]);
      if (mode === 'expired') {
        expect(refreshed.text).toContain('退出请求已失效');
        expect(refreshed.enabledButton('全部停卡并退出')).toBeUndefined();
      } else {
        expect(refreshed.enabledButton('重试核查')).toBeDefined();
        expect(refreshed.enabledButton('保留会话并退出')).toBeDefined();
      }
      if (mode === 'changed') expect(refreshed.text).toContain('different');
      if (mode === 'new-g4') {
        expect(refreshed.text).toContain('G4 保持连接');
        expect(refreshed.enabledButton('全部停卡并退出')).toBeUndefined();
      }
    },
  );

  it('rechecks native authorization between releases and keeps remaining sessions on revocation', async () => {
    const h = harness.current;
    h.onSessions = () => ({ complete: true, sessions: [sessionOf('first'), sessionOf('second')], errors: [] });
    h.onStop = () => { h.nativeAuthorized = false; };
    const initial = await mountAndPrompt();
    await initial.enabledButton('全部停卡并退出')!.onClick!();
    const refreshed = renderModal();
    expect([h.stopTargets, h.confirmCalls]).toEqual([['first'], 0]);
    expect(refreshed.text).toContain('second');
    expect(refreshed.text).not.toContain('first');
    expect(refreshed.text).toContain('退出请求已失效');
  });

  it.each(['endpoint', 'account', 'startedAt', 'protected', 'duplicate', 'unknown', 'timeout', 'new-session', 'incomplete'] as const)(
    'stops after the first acknowledged card when the next fresh check reports %s', async (mode) => {
      const h = harness.current;
      const first = { ...sessionOf('first', 'prov-a'), accountId: 'account-a', endpoint: 'endpoint-a' };
      const second = {
        ...sessionOf('same-name', 'prov-b'), accountId: 'account-b', endpoint: 'endpoint-b',
        startedAt: '2026-12-26T12:00:00.000Z',
      };
      const initialSessions = { complete: true, sessions: [first, second], errors: [] };
      const firstStop = deferred<void>();
      h.onStop = (session) => session.id === first.id ? firstStop.promise : undefined;
      h.onSessions = (call, signal) => {
        if (call <= 2) return initialSessions;
        if (mode === 'timeout') {
          return new Promise((_, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        const changed = {
          ...second,
          ...(mode === 'endpoint' ? { endpoint: 'replacement-endpoint' } : {}),
          ...(mode === 'account' ? { accountId: 'different-account' } : {}),
          ...(mode === 'startedAt' ? { startedAt: '2026-12-26T12:05:00.000Z' } : {}),
          ...(mode === 'protected' ? { hardware: 'G4' } : {}),
          ...(mode === 'unknown' ? { accountId: undefined } : {}),
        };
        const sessions = [
          first, changed,
          ...(mode === 'duplicate' ? [changed] : mode === 'new-session' ? [sessionOf('unconfirmed-third')] : []),
        ];
        return { complete: mode !== 'incomplete', sessions, errors: [] };
      };

      vi.useFakeTimers();
      const initial = await mountAndPrompt();
      const pending = initial.enabledButton('全部停卡并退出')!.onClick!();
      await flush();
      expect([h.sessionCalls, h.stopTargets, h.confirmCalls]).toEqual([2, ['first'], 0]);
      firstStop.resolve();
      await flush();
      expect(h.sessionCalls).toBe(3);
      if (mode === 'timeout') {
        expect(h.stopTargets).toEqual(['first']);
        await vi.advanceTimersByTimeAsync(8_000);
      }
      await pending; await flush();
      const refreshed = renderModal();
      expect([refreshed.open, h.stopTargets, h.confirmCalls]).toEqual([true, ['first'], 0]);
      expect(refreshed.text).toContain('已暂停停卡');
      expect(refreshed.text).not.toContain('first');
      expect(refreshed.enabledButton('重试核查')).toBeDefined();
      expect(refreshed.enabledButton('保留会话并退出')).toBeDefined();
    },
  );

  it.each([true, false])('continues with the exact second card when the acknowledged first is still listed = %s', async (showFirst) => {
    const h = harness.current;
    const first = sessionOf('first');
    const second = sessionOf('second');
    h.onSessions = (call) => ({
      complete: true, sessions: call <= 2 ? [first, second] : showFirst ? [second, { ...first, status: 'stopping' }] : [second],
      errors: [],
    });
    const initial = await mountAndPrompt();
    await initial.enabledButton('全部停卡并退出')!.onClick!();
    expect([h.sessionCalls, h.stopTargets, h.confirmCalls]).toEqual([3, ['first', 'second'], 1]);
  });

  it.each(['id', 'address'] as const)('sends no stop when two displayed rows share the same provider %s', async (alias) => {
    const h = harness.current;
    const first = sessionOf('first');
    const second = {
      ...sessionOf('second'),
      ...(alias === 'id' ? { id: first.id } : { endpoint: first.endpoint }),
    };
    h.onSessions = () => ({ complete: true, sessions: [first, second], errors: [] });
    const initial = await mountAndPrompt();
    await initial.enabledButton('全部停卡并退出')!.onClick!();
    expect([h.sessionCalls, h.stopTargets, h.confirmCalls]).toEqual([2, [], 0]);
    expect(renderModal().text).toContain('已暂停停卡');
  });

  it.each([false, undefined])('keeps an incomplete empty overview open when complete is %s', async (complete) => {
    const h = harness.current;
    h.onSessions = () => ({ complete, sessions: [], errors: [] });
    const refreshed = await mountAndPrompt();
    expect([refreshed.open, h.stopTargets, h.confirmCalls]).toEqual([true, [], 0]);
    expect(refreshed.text).toContain('未能完整核查云端算力会话');
    expect(refreshed.text).toContain('退出会保留云端会话');
    expect(refreshed.enabledButton('重试核查')).toBeDefined();
    expect(refreshed.enabledButton('全部停卡并退出')).toBeUndefined();
    await refreshed.enabledButton('仍要退出')!.onClick!();
    expect([h.stopTargets, h.confirmCalls]).toEqual([[], 1]);
  });

  it('retains cached rows for a known incomplete overview without offering bulk release', async () => {
    const h = harness.current;
    h.onSessions = () => ({ complete: false, sessions: [sessionOf('cached-card')], errors: [] });
    const refreshed = await mountAndPrompt();
    expect(refreshed.text).toContain('cached-card');
    expect(refreshed.enabledButton('全部停卡并退出')).toBeUndefined();
    expect(refreshed.enabledButton('保留会话并退出')).toBeDefined();
    expect(refreshed.enabledButton('重试核查')).toBeDefined();
    expect([h.stopTargets, h.confirmCalls]).toEqual([[], 0]);
  });

  it('returns to an explicit recheck when the backend rejects a stale snapshot with 409', async () => {
    const h = harness.current;
    h.onSessions = () => ({ complete: true, sessions: [sessionOf('same-name')], errors: [] });
    h.onStop = () => { throw Object.assign(new Error('should not show unknown details'), { status: 409, code: 'compute_session_changed' }); };
    const initial = await mountAndPrompt();
    await initial.enabledButton('全部停卡并退出')!.onClick!();
    const refreshed = renderModal();
    expect([refreshed.open, h.stopTargets, h.confirmCalls]).toEqual([true, ['same-name'], 0]);
    expect(refreshed.text).toContain('会话身份核对失败');
    expect(refreshed.text).not.toContain('should not show unknown details');
    expect(refreshed.enabledButton('重试核查')).toBeDefined();
  });

  it('partial stop failure: keeps only B2 after B1 succeeds and B2 throws, retry never re-stops B1', async () => {
    const h = harness.current;
    let b2Attempts = 0;
    let b1Released = false;
    h.onSessions = () => ({ complete: true, sessions: [
      { ...sessionOf('B1', 'prov-1'), status: b1Released ? 'stopping' : 'running' }, sessionOf('B2', 'prov-2'),
    ], errors: [] });
    h.onStop = (session) => {
      if (session.name === 'B1') b1Released = true;
      if (session.name === 'B2' && ++b2Attempts === 1) throw new Error('stop B2 failed');
    };
    const initial = await mountAndPrompt();
    await initial.enabledButton('全部停卡并退出')!.onClick!(); await flush();
    expect([h.stopTargets, h.confirmCalls, h.toasts.length]).toEqual([['B1', 'B2'], 0, 0]);
    expect(renderModal().text).toContain('停卡失败');
    expect(renderModal().text).toContain('stop B2 failed');

    const afterFail = renderModal();
    expect(afterFail.open).toBe(true);
    expect(afterFail.text).toContain('B2');
    expect(afterFail.text).not.toContain('B1');

    const retryStop = afterFail.enabledButton('全部停卡并退出')!.onClick!;
    await retryStop(); await flush();
    expect([h.stopTargets, h.confirmCalls]).toEqual([['B1', 'B2', 'B2'], 1]);
    await retryStop(); await flush();
    expect([h.stopTargets, h.confirmCalls]).toEqual([['B1', 'B2', 'B2'], 1]);
  });
});
