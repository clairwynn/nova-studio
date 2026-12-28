import type { ComputeSession } from '@stelaxis/plugin-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Cleanup = () => void;
type EffectEntry = { fn: () => void | Cleanup; deps?: readonly unknown[]; cleanup?: Cleanup };
type HookSlot = { states: unknown[]; effects: EffectEntry[]; pending: number[]; stateIdx: number; effectIdx: number; quitHandlers: (() => void)[] };
type NodeLike = { type?: unknown; props?: Record<string, unknown> };
type BtnInfo = { disabled: boolean; onClick?: () => unknown };
type View = { open: boolean; title: string; onClose?: () => unknown; text: string; buttons: Map<string, BtnInfo> };
type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
type SessionsReply = { complete?: boolean; sessions: ComputeSession[]; errors: { providerId: string; error: string }[] };
type HealthReply = { ok: boolean; runsActive: number };

const deferred = <T>(): Deferred<T> => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  return { promise: new Promise<T>((res, rej) => { resolve = res; reject = rej; }), resolve, reject };
};
const sess = (name: string): ComputeSession => ({
  accountId: 'test-account', endpoint: `test-${name}`, startedAt: '2026-12-26T12:00:00.000Z',
  id: `id-${name}`, name, providerId: 'fixture', hardware: 'L4', gpuName: 'NVIDIA L4', vramMib: 23034, status: 'running', watchdogArmed: false,
});
const ERR_OTHER = [{ providerId: 'other', error: 'offline' }];
const IDLE_S: SessionsReply = { complete: true, sessions: [], errors: [] };
const IDLE_H: HealthReply = { ok: true, runsActive: 0 };
const OLD_A: SessionsReply = { complete: true, sessions: [sess('old-A')], errors: ERR_OTHER };
const SESSIONS_URL = '/api/core/compute/sessions?fresh=1';
const HEALTH_URL = '/api/core/health';
const STOP_URL = '/api/core/compute/stop';

const mocks = vi.hoisted(() => {
  const sameDeps = (a?: readonly unknown[], b?: readonly unknown[]): boolean =>
    Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));
  const state = {
    activeSlot: null as HookSlot | null,
    queries: { sessions: 0, health: 0 },
    stopTargets: [] as string[],
    confirmCalls: 0,
    toasts: [] as [string, string, string | undefined][],
    onSessions: async (_n: number): Promise<SessionsReply> => IDLE_S,
    onHealth: async (_n: number): Promise<HealthReply> => IDLE_H,
    onConfirm: async (_n: number): Promise<void> => {},
  };
  const slotOf = (): HookSlot => { if (!state.activeSlot) throw new Error('no active hook slot'); return state.activeSlot; };
  const useState = <T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
    const slot = slotOf();
    const idx = slot.stateIdx++;
    if (!(idx in slot.states)) slot.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
    return [slot.states[idx] as T, (next) => { slot.states[idx] = typeof next === 'function' ? (next as (p: T) => T)(slot.states[idx] as T) : next; }];
  };
  const useRef = <T>(initial: T): { current: T } => useState({ current: initial })[0];
  const useEffect = (fn: () => void | Cleanup, deps?: readonly unknown[]): void => {
    const slot = slotOf();
    const idx = slot.effectIdx++;
    const prev = slot.effects[idx];
    if (!prev || !sameDeps(prev.deps, deps)) { slot.effects[idx] = { fn, deps, cleanup: prev?.cleanup }; slot.pending.push(idx); }
  };
  const apiFetch = async <T>(url: string, init?: RequestInit): Promise<T> => {
    if (url.endsWith('/settings')) return { scopes: [] } as T;
    if (url === HEALTH_URL) return (await state.onHealth(++state.queries.health)) as T;
    if (url === SESSIONS_URL) return (await state.onSessions(++state.queries.sessions)) as T;
    if (url === STOP_URL) {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { session?: { name?: string } };
      state.stopTargets.push(body.session?.name ?? 'unknown');
      return {} as T;
    }
    throw new Error(`unexpected fetch url: ${url}`);
  };
  const confirmDesktopQuit = async (): Promise<void> => state.onConfirm(++state.confirmCalls);
  const onDesktopQuitRequested = async (handler: () => void): Promise<() => void> => {
    const slot = state.activeSlot;
    if (slot) slot.quitHandlers.push(handler);
    return () => { if (!slot) return; const i = slot.quitHandlers.indexOf(handler); if (i >= 0) slot.quitHandlers.splice(i, 1); };
  };
  const toast = (level: string, title: string, detail?: string): void => { state.toasts.push([level, title, detail]); };
  return { state, useState, useRef, useEffect, apiFetch, confirmDesktopQuit, onDesktopQuitRequested, toast };
});

vi.mock('react', () => ({ default: {}, useState: mocks.useState, useRef: mocks.useRef, useEffect: mocks.useEffect }));
vi.mock('lucide-react', () => ({ AlertTriangle: 'AlertTriangle', ShieldCheck: 'ShieldCheck', Shield: 'Shield' }));
vi.mock('@stelaxis/ui', () => ({ Modal: 'Modal', Button: 'Button', Badge: 'Badge' }));
vi.mock('../src/lib/eventStream.js', () => ({ useEventStream: () => ({ subscribe: () => () => {} }) }));
vi.mock('../src/lib/toast.js', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('../src/lib/api.js', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('../src/lib/desktopBridge.js', () => ({
  setCloseToTray: async () => {}, cancelDesktopQuit: async () => {},
  getDesktopQuitRequest: () => 'test-request', validateDesktopQuitRequest: async () => true,
  onDesktopQuitRequested: mocks.onDesktopQuitRequested, confirmDesktopQuit: mocks.confirmDesktopQuit,
}));

import { QuitGuardModal } from '../src/components/QuitGuardModal.js';

const tick = async (rounds = 8): Promise<void> => { for (let i = 0; i < rounds; i += 1) await new Promise<void>((r) => setImmediate(r)); };
const textOf = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return node && typeof node === 'object' ? textOf((node as NodeLike).props?.children) : '';
};
const liveSlots: HookSlot[] = [];
const createSlot = (): HookSlot => {
  const slot: HookSlot = { states: [], effects: [], pending: [], stateIdx: 0, effectIdx: 0, quitHandlers: [] };
  liveSlots.push(slot);
  return slot;
};
const renderSlot = (slot: HookSlot): View => {
  slot.stateIdx = 0;
  slot.effectIdx = 0;
  mocks.state.activeSlot = slot;
  const tree = QuitGuardModal({}) as NodeLike | null;
  for (const idx of slot.pending.splice(0, slot.pending.length)) {
    const entry = slot.effects[idx];
    if (!entry) continue;
    entry.cleanup?.();
    const res = entry.fn();
    entry.cleanup = typeof res === 'function' ? res : undefined;
  }
  const props = tree?.props ?? {};
  const open = props.open === true;
  const title = typeof props.title === 'string' ? props.title : '';
  const buttons = new Map<string, BtnInfo>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    const n = node as NodeLike;
    if (n.type === 'Button' && n.props) {
      buttons.set(textOf(n.props.children).trim(), {
        disabled: Boolean(n.props.disabled),
        onClick: typeof n.props.onClick === 'function' ? (n.props.onClick as () => unknown) : undefined,
      });
    }
    walk(n.props?.children);
  };
  if (open) walk(props.children);
  return { open, title, onClose: typeof props.onClose === 'function' ? (props.onClose as () => unknown) : undefined, text: open ? `${title}\n${textOf(props.children)}` : '', buttons };
};
const unmountSlot = (slot: HookSlot): void => { for (const e of slot.effects) { e.cleanup?.(); e.cleanup = undefined; } };
const remountSlot = (slot: HookSlot): View => { slot.pending = slot.effects.map((_, i) => i); return renderSlot(slot); };
const emitQuit = async (slot: HookSlot): Promise<void> => { slot.quitHandlers.at(-1)?.(); await tick(); };
const btn = (view: View, label: string): (() => unknown) => {
  const b = view.buttons.get(label);
  expect(b, `button "${label}"`).toBeDefined();
  expect(b?.disabled, `button "${label}" enabled`).toBe(false);
  expect(b?.onClick).toBeTypeOf('function');
  return b!.onClick!;
};
const expectNoStopOrKeep = (view: View): void => {
  for (const label of ['全部停卡并退出', '保留会话并退出']) {
    const b = view.buttons.get(label);
    if (b) expect(b.disabled).toBe(true);
  }
};
const startWithOldA = async () => {
  const slot = createSlot();
  renderSlot(slot);
  await tick();
  await emitQuit(slot);
  const view = renderSlot(slot);
  expect([view.open, view.text.includes('old-A')]).toEqual([true, true]);
  return { slot, oldStop: btn(view, '全部停卡并退出'), oldKeep: btn(view, '保留会话并退出'), retry: btn(view, '重试核查') };
};
const resetCounters = (): void => {
  Object.assign(mocks.state, { queries: { sessions: 0, health: 0 }, stopTargets: [], confirmCalls: 0, toasts: [], onSessions: async () => OLD_A, onHealth: async () => IDLE_H, onConfirm: async () => {} });
};

beforeEach(() => { mocks.state.activeSlot = null; resetCounters(); });
afterEach(() => { while (liveSlots.length > 0) { const s = liveSlots.pop(); if (s) unmountSlot(s); } });

describe('QuitGuardModal failure, cancel, confirm-error, and remount regressions', () => {
  it.each([
    { mode: 'http-500', expected: 'HTTP 500', reply: async () => { throw new Error('HTTP 500: server down'); } },
    { mode: 'throw', expected: 'socket reset', reply: async () => { throw new Error('socket reset'); } },
    { mode: 'provider-error-only', expected: 'timeout', reply: async () => ({ complete: true, sessions: [], errors: [{ providerId: 'other', error: 'timeout' }] }) },
  ])('clears old-A and blocks stale closures when retry fails ($mode)', async ({ expected, reply }) => {
    const first = await startWithOldA();
    mocks.state.onSessions = async (n) => (n === 1 ? OLD_A : reply());
    await first.retry(); await tick();
    const after = renderSlot(first.slot);
    expect([after.open, mocks.state.queries, after.text.includes(expected), after.text.includes('old-A')]).toEqual([true, { sessions: 2, health: 2 }, true, false]);
    expectNoStopOrKeep(after);
    btn(after, '重试核查'); btn(after, '仍要退出'); btn(after, '取消退出');
    await first.oldStop(); await first.oldKeep(); await tick();
    expect([mocks.state.stopTargets, mocks.state.confirmCalls]).toEqual([[], 0]);
  });

  it.each(['cancel-button', 'modal-close'] as const)('ignores stale retry result after %s and only allows fresh-C afterwards', async (via) => {
    const gate = deferred<SessionsReply>();
    const first = await startWithOldA();
    mocks.state.onSessions = async (n) => (n === 2 ? gate.promise : { complete: true, sessions: [sess('fresh-C')], errors: [] });
    await first.retry(); await tick();
    const checking = renderSlot(first.slot);
    expect([checking.open, checking.title.includes('正在核查'), checking.text.includes('old-A')]).toEqual([true, true, false]);
    expectNoStopOrKeep(checking);
    const cancel = btn(checking, '取消退出');
    await (via === 'cancel-button' ? cancel() : checking.onClose?.()); await tick();
    expect(renderSlot(first.slot).open).toBe(false);
    gate.resolve({ complete: true, sessions: [sess('stale-X')], errors: [] }); await tick();
    await first.oldStop(); await first.oldKeep(); await tick();
    expect([renderSlot(first.slot).open, mocks.state.queries, mocks.state.stopTargets, mocks.state.confirmCalls]).toEqual([false, { sessions: 2, health: 1 }, [], 0]);
    await emitQuit(first.slot);
    const fresh = renderSlot(first.slot);
    expect([fresh.open, fresh.text.includes('fresh-C'), fresh.text.includes('old-A'), fresh.text.includes('stale-X')]).toEqual([true, true, false, false]);
    await first.oldStop(); await first.oldKeep(); await tick();
    expect([mocks.state.stopTargets, mocks.state.confirmCalls]).toEqual([[], 0]);
    await btn(fresh, '全部停卡并退出')(); await tick();
    expect([mocks.state.stopTargets, mocks.state.confirmCalls, renderSlot(first.slot).open]).toEqual([['fresh-C'], 1, false]);
  });

  it.each(['retry', 'force'] as const)('keeps billingSessions empty on auto-confirm failure and recovers via %s', async (recovery) => {
    mocks.state.onConfirm = async (n) => { if (n === 1) throw new Error('ipc auto down'); };
    const first = await startWithOldA();
    mocks.state.onSessions = async () => IDLE_S;
    await first.retry(); await tick();
    const failed = renderSlot(first.slot);
    expect([failed.open, mocks.state.confirmCalls, failed.text.includes('退出确认失败'), failed.text.includes('ipc auto down'), failed.text.includes('old-A')]).toEqual([true, 1, true, true, false]);
    expectNoStopOrKeep(failed);
    await first.oldStop(); await first.oldKeep(); await tick();
    expect([mocks.state.stopTargets, mocks.state.confirmCalls]).toEqual([[], 1]);
    await btn(failed, recovery === 'retry' ? '重试核查' : '仍要退出')(); await tick();
    expect([mocks.state.stopTargets, mocks.state.confirmCalls, renderSlot(first.slot).open]).toEqual([[], 2, false]);
  });

  it.each(['retry', 'force'] as const)('clears old-A on explicit confirm failure and recovers via %s', async (recovery) => {
    mocks.state.onConfirm = async (n) => { if (n === 1) throw new Error('ipc explicit down'); };
    const first = await startWithOldA();
    await first.oldKeep(); await tick();
    const failed = renderSlot(first.slot);
    expect([failed.open, mocks.state.confirmCalls, failed.text.includes('退出确认失败'), failed.text.includes('ipc explicit down'), failed.text.includes('old-A')]).toEqual([true, 1, true, true, false]);
    expect(mocks.state.toasts).toContainEqual(['error', '退出确认失败，请重试', 'ipc explicit down']);
    expectNoStopOrKeep(failed);
    await first.oldStop(); await first.oldKeep(); await tick();
    expect([mocks.state.stopTargets, mocks.state.confirmCalls]).toEqual([[], 1]);
    if (recovery === 'retry') {
      mocks.state.onSessions = async () => ({ complete: true, sessions: [sess('fresh-C')], errors: [] });
      await btn(failed, '重试核查')(); await tick();
      const fresh = renderSlot(first.slot);
      expect([fresh.text.includes('fresh-C'), fresh.text.includes('old-A')]).toEqual([true, false]);
      await btn(fresh, '全部停卡并退出')(); await tick();
      expect([mocks.state.stopTargets, mocks.state.confirmCalls, renderSlot(first.slot).open]).toEqual([['fresh-C'], 2, false]);
    } else {
      await btn(failed, '仍要退出')(); await tick();
      expect([mocks.state.stopTargets, mocks.state.confirmCalls, renderSlot(first.slot).open]).toEqual([[], 2, false]);
    }
  });

  it.each(['old-A', 'idle'] as const)('drops late %s retry after unmount/remount (same controller and fresh mount)', async (lateMode) => {
    for (const kind of ['same', 'fresh'] as const) {
      resetCounters();
      const gate = deferred<SessionsReply>();
      const first = await startWithOldA();
      mocks.state.onSessions = async (n) => (n === 2 ? gate.promise : { complete: true, sessions: [sess('fresh-D')], errors: [] });
      await first.retry(); await tick();
      unmountSlot(first.slot);
      const target = kind === 'same' ? first.slot : createSlot();
      expect((kind === 'same' ? remountSlot(target) : renderSlot(target)).open).toBe(false);
      await tick();
      gate.resolve(lateMode === 'old-A' ? { complete: true, sessions: [sess('old-A')], errors: [] } : IDLE_S); await tick();
      await first.oldStop(); await first.oldKeep(); await tick();
      expect([renderSlot(target).open, mocks.state.queries, mocks.state.stopTargets, mocks.state.confirmCalls]).toEqual([false, { sessions: 2, health: 1 }, [], 0]);
      await emitQuit(target);
      const fresh = renderSlot(target);
      expect([fresh.text.includes('fresh-D'), fresh.text.includes('old-A')]).toEqual([true, false]);
      await first.oldStop(); await tick();
      expect(mocks.state.stopTargets).toEqual([]);
      await btn(fresh, '全部停卡并退出')(); await tick();
      expect([mocks.state.stopTargets, mocks.state.confirmCalls, renderSlot(target).open]).toEqual([['fresh-D'], 1, false]);
      unmountSlot(target);
    }
  });
});
