import React, { type ReactElement, type ReactNode } from 'react';
import type { ComputeSession } from '@nova/plugin-sdk';
import { Button, Modal } from '@nova/ui';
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
  healthCalls: number;
  toasts: { kind: string; title: string; detail?: string }[];
  onSessions: (call: number) => Promise<AggregatedSessionsResponse> | AggregatedSessionsResponse;
  onHealth: (call: number) => Promise<CoreHealthResponse> | CoreHealthResponse;
  onStop: (session: ComputeSession) => Promise<void> | void;
  onConfirm: () => Promise<void> | void;
}

const sessionOf = (name: string, providerId = 'fixture'): ComputeSession => ({
  id: `sess-${name}`, providerId, name, hardware: 'T4', gpuName: 'Tesla T4', status: 'running', watchdogArmed: false,
});
const emptySessions = (): AggregatedSessionsResponse => ({ providersCount: 1, sessions: [], errors: [] });
const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  return { promise: new Promise<T>((res) => { resolve = res; }), resolve };
};
const flush = async (): Promise<void> => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };

const harness = vi.hoisted(() => {
  const fresh = (): HarnessState => ({
    states: [], effects: [], pending: [], hookIdx: 0, effectIdx: 0, quitHandler: null,
    stopTargets: [], stopCalls: [], confirmCalls: 0, sessionCalls: 0, healthCalls: 0, toasts: [],
    onSessions: () => ({ providersCount: 1, sessions: [], errors: [] }),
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
    if (url === '/api/core/compute/sessions?fresh=1') return h.onSessions(++h.sessionCalls);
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
  afterEach(() => { unmountModal(); });

  it('window 1 (checking): shows checking title, hides stale stop, and blocks captured old onClick', async () => {
    const h = harness.current;
    const retryGate = deferred<AggregatedSessionsResponse>();
    h.onSessions = (call) => call === 1
      ? { sessions: [sessionOf('old-A')], errors: [{ providerId: 'other', error: 'offline' }] }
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
      ? { sessions: [sessionOf('old-A')], errors: [{ providerId: 'other', error: 'offline' }] }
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
      ? { sessions: [sessionOf('old-A', 'prov-a')], errors: [{ providerId: 'other', error: 'offline' }] }
      : { sessions: [sessionOf('fresh-B', 'prov-b')], errors: [] };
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
    h.onSessions = () => ({ sessions: [sessionOf('fresh-B', 'prov-b')], errors: [] });
    h.onStop = () => stopGate.promise;
    const view = await mountAndPrompt();
    const stopClick = view.enabledButton('全部停卡并退出')!.onClick!;
    const [firstClick, secondClick] = [stopClick(), stopClick()];
    expect([h.stopTargets, h.confirmCalls]).toEqual([['fresh-B'], 0]);
    stopGate.resolve();
    await Promise.all([firstClick, secondClick]); await flush();
    expect([h.stopTargets, h.confirmCalls]).toEqual([['fresh-B'], 1]);
  });

  it('partial stop failure: keeps only B2 after B1 succeeds and B2 throws, retry never re-stops B1', async () => {
    const h = harness.current;
    let b2Attempts = 0;
    h.onSessions = () => ({ sessions: [sessionOf('B1', 'prov-1'), sessionOf('B2', 'prov-2')], errors: [] });
    h.onStop = (session) => { if (session.name === 'B2' && ++b2Attempts === 1) throw new Error('stop B2 failed'); };
    const initial = await mountAndPrompt();
    await initial.enabledButton('全部停卡并退出')!.onClick!(); await flush();
    expect([h.stopTargets, h.confirmCalls, h.toasts.length]).toEqual([['B1', 'B2'], 0, 1]);
    expect(h.toasts[0]?.title).toContain('停卡失败');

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
