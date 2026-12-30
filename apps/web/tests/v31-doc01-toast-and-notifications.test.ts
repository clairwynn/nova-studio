import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComputeSession } from '@stelaxis/plugin-sdk';
import { createTreeHarness, findNodes, PORTAL, textOf, type CompFn, type VNode } from './v31-doc01-harness.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC = path.resolve(HERE, '../src');
const UI_SRC = path.resolve(HERE, '../../../packages/ui/src');

const notifMock = vi.hoisted(() => ({
  granted: false,
  permissionResult: 'granted' as 'granted' | 'denied',
  isPermissionGranted: vi.fn<() => Promise<boolean>>(),
  requestPermission: vi.fn<() => Promise<'granted' | 'denied'>>(),
  sendNotification: vi.fn<(payload: { title: string; body?: string }) => void>(),
}));
vi.mock('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: () => notifMock.isPermissionGranted(),
  requestPermission: () => notifMock.requestPermission(),
  sendNotification: (payload: { title: string; body?: string }) => notifMock.sendNotification(payload),
}));

import { backgroundNotificationsEnabled, sendDesktopNotification, setBackgroundNotifications } from '../src/lib/desktopBridge.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  notifMock.isPermissionGranted.mockReset();
  notifMock.requestPermission.mockReset();
  notifMock.sendNotification.mockReset();
  notifMock.granted = false;
  notifMock.permissionResult = 'granted';
});

describe('Doc 01 §1 & Doc 11 §3 #1: Toast Portal, timers, pause, overflow, context memoization & tokens', () => {
  it('enforces unified z-index scale (toast 300 > overlay 100) and zero backdrop blur in CSS', () => {
    const tokens = fs.readFileSync(path.join(UI_SRC, 'tokens.css'), 'utf8');
    const css = fs.readFileSync(path.join(WEB_SRC, 'index.css'), 'utf8');
    const spot = fs.readFileSync(path.join(WEB_SRC, 'components/SpotlightModal.tsx'), 'utf8');
    for (const rule of ['--stelaxis-z-sticky: 20;', '--stelaxis-z-popover: 40;', '--stelaxis-z-overlay: 100;', '--stelaxis-z-toast: 300;']) {
      expect(tokens).toContain(rule);
    }
    expect(css).toContain('z-index: var(--stelaxis-z-toast);');
    expect(css).toContain('width: min(360px, calc(100vw - 2rem));');
    expect(tokens).not.toMatch(/backdrop-filter\s*:\s*blur/i);
    expect(spot).not.toMatch(/backdrop-blur|z-\[80\]/);
  });

  it('portals to document.body with zero CLS, stable memoized context, level timers, hover/focus pause, and 4-error collapse', () => {
    vi.useFakeTimers();
    const fakeBody = { tagName: 'BODY' };
    vi.stubGlobal('document', { body: fakeBody });
    const h = createTreeHarness();
    const { ToastProvider } = h.evalMod(path.join(WEB_SRC, 'lib/toast.tsx')) as { ToastProvider: CompFn };
    const ctxRefs: { toast: (l: string, t: string, d?: string, s?: string) => void; dismiss: (id: number) => void }[] = [];
    const draw = () => {
      const tree = h.render(() => h.jsx(ToastProvider, { children: h.jsx('main', { children: 'app' }) }));
      const provider = findNodes(tree, (n) => n.type === 'ContextProvider')[0]!;
      ctxRefs.push(provider.props.value as (typeof ctxRefs)[number]);
      const portal = findNodes(tree, (n) => n.type === PORTAL)[0];
      const region = portal ? findNodes(portal, (n) => n.props['data-testid'] === 'toast-region')[0] : undefined;
      const cards = region ? findNodes(region, (n) => String(n.props.className ?? '').includes('stelaxis-toast-card') && typeof n.props.onMouseEnter === 'function') : [];
      return { tree, portal, region, cards };
    };

    try {
      let view = draw();
      expect(view.portal).toBeUndefined();
      const api = ctxRefs[0]!;

      // 3 errors + 1 success: errors persist past 60s and never evict success; context value remains identical.
      api.toast('error', 'E1', undefined, 'subj:1');
      api.toast('error', 'E2');
      api.toast('error', 'E3');
      api.toast('success', '保存成功');
      view = draw();
      expect(Object.is(ctxRefs.at(-1), api)).toBe(true);
      expect(view.portal?.props.target).toBe(fakeBody);
      expect(String(view.region?.props.className)).toContain('fixed top-12 right-4 pointer-events-none');
      expect(view.cards.every((c) => String(c.props.className).includes('pointer-events-auto'))).toBe(true);
      expect(textOf(view.region)).toContain('保存成功');

      // Success auto-dismisses at 3000ms while errors persist past 60s.
      vi.advanceTimersByTime(2999);
      expect(textOf(draw().region)).toContain('保存成功');
      vi.advanceTimersByTime(1);
      expect(textOf(draw().region)).not.toContain('保存成功');
      vi.advanceTimersByTime(60_000);
      expect(draw().cards.map(textOf)).toEqual(['E3', 'E2', 'E1']);

      // Same-subject success clears E1; info auto-dismisses at 3000ms.
      api.toast('success', '已恢复', undefined, 'subj:1');
      api.toast('info', '提示信息');
      view = draw();
      expect(textOf(view.region)).not.toContain('E1');
      expect(textOf(view.region)).toContain('提示信息');
      vi.advanceTimersByTime(3000);
      expect(textOf(draw().region)).not.toContain('提示信息');

      // Warning lasts 6000ms and pauses on hover & keyboard focus.
      api.toast('warning', '磁盘偏紧');
      view = draw();
      const warnCard = () => draw().cards.find((c) => textOf(c).includes('磁盘偏紧'));
      vi.advanceTimersByTime(4000);
      (warnCard()!.props.onMouseEnter as () => void)();
      draw();
      vi.advanceTimersByTime(10_000);
      expect(warnCard()).toBeDefined();
      (warnCard()!.props.onFocus as () => void)();
      (warnCard()!.props.onMouseLeave as () => void)();
      draw();
      vi.advanceTimersByTime(10_000);
      expect(warnCard()).toBeDefined();
      const inner = {};
      (warnCard()!.props.onBlur as (e: unknown) => void)({ currentTarget: { contains: (t: unknown) => t === inner }, relatedTarget: inner });
      draw();
      vi.advanceTimersByTime(10_000);
      expect(warnCard()).toBeDefined();
      (warnCard()!.props.onBlur as (e: unknown) => void)({ currentTarget: { contains: () => false }, relatedTarget: null });
      draw();
      vi.advanceTimersByTime(1999);
      expect(warnCard()).toBeDefined();
      vi.advanceTimersByTime(1);
      expect(warnCard()).toBeUndefined();

      // 5 errors collapse to 4 + overflow toggle + 清空错误 while keeping max 2 non-errors intact.
      api.toast('error', 'E4');
      api.toast('error', 'E5');
      api.toast('error', 'E6');
      api.toast('info', 'N1');
      api.toast('info', 'N2');
      api.toast('info', 'N3');
      view = draw();
      expect(textOf(view.region)).toContain('还有 1 条错误');
      expect(textOf(view.region)).not.toContain('N1');
      expect(textOf(view.region)).toContain('N2');
      expect(textOf(view.region)).toContain('N3');
      expect(view.cards.filter((c) => textOf(c).startsWith('E'))).toHaveLength(4);
      const toggle = findNodes(view.region, (n) => n.type === 'button' && textOf(n).includes('还有 1 条错误'))[0]!;
      expect(toggle.props['aria-expanded']).toBe(false);
      (toggle.props.onClick as () => void)();
      view = draw();
      expect(view.cards.filter((c) => textOf(c).startsWith('E'))).toHaveLength(5);
      const clearBtn = findNodes(view.region, (n) => n.type === 'button' && textOf(n) === '清空错误')[0]!;
      (clearBtn.props.onClick as () => void)();
      view = draw();
      expect(view.cards.filter((c) => textOf(c).startsWith('E'))).toHaveLength(0);
      expect(textOf(view.region)).toContain('N3');
      expect(ctxRefs.every((ref) => Object.is(ref, api))).toBe(true);
    } finally { h.unmount(); }
  });
});

describe('Doc 01 §1.2 #5 & Doc 11 §3 #1: focus-gated desktop notifications & QuitGuardModal stop error', () => {
  it('suppresses OS notifications while focused and requests permission only on explicit opt-in', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {},
      localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) },
    });
    const doc = { hidden: false, hasFocus: () => true };
    vi.stubGlobal('document', doc);
    notifMock.isPermissionGranted.mockImplementation(async () => notifMock.granted);
    notifMock.requestPermission.mockImplementation(async () => {
      if (notifMock.permissionResult === 'granted') notifMock.granted = true;
      return notifMock.permissionResult;
    });

    expect(backgroundNotificationsEnabled()).toBe(false);
    await sendDesktopNotification('训练完成', '详情');
    expect(notifMock.requestPermission).not.toHaveBeenCalled();
    expect(notifMock.sendNotification).not.toHaveBeenCalled();

    // Explicit opt-in in Settings requests permission once.
    expect(await setBackgroundNotifications(true)).toBe(true);
    expect(notifMock.requestPermission).toHaveBeenCalledTimes(1);
    expect(backgroundNotificationsEnabled()).toBe(true);

    // Window focused: MUST NOT send OS notification.
    await sendDesktopNotification('聚焦不弹窗', '应用内已显示');
    expect(notifMock.sendNotification).not.toHaveBeenCalled();

    // Window blurred / hidden: sends OS notification without re-requesting permission.
    doc.hasFocus = () => false;
    await sendDesktopNotification('后台完成', 'LoRA 已导出');
    expect(notifMock.sendNotification).toHaveBeenCalledExactlyOnceWith({ title: '后台完成', body: 'LoRA 已导出' });
    expect(notifMock.requestPermission).toHaveBeenCalledTimes(1);

    // Permission revoked later: never silently calls requestPermission during sendDesktopNotification.
    notifMock.granted = false;
    await sendDesktopNotification('再次通知');
    expect(notifMock.requestPermission).toHaveBeenCalledTimes(1);
    expect(notifMock.sendNotification).toHaveBeenCalledTimes(1);

    // Throwing localStorage.setItem fails cleanly.
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {},
      localStorage: { getItem: () => null, setItem: () => { throw new Error('quota'); } },
    });
    expect(await setBackgroundNotifications(false)).toBe(false);
  });

  it('keeps non-409 stop failure visible inline in QuitGuardModal role=alert without auto-dismissing', async () => {
    vi.useFakeTimers();
    const h = createTreeHarness();
    let quitHandler: (() => void) | null = null;
    const toasts: unknown[][] = [];
    let confirmCalls = 0;
    const session: ComputeSession = {
      id: 's1', name: 'gpu-01', providerId: 'prov', accountId: 'acc', endpoint: 'ep-1',
      startedAt: '2026-12-26T12:00:00.000Z', hardware: 'L4', status: 'running', watchdogArmed: false,
    };
    const { createQuitGuardController } = await import('../src/components/quitGuardCheck.js');
    const { getQuitSessionProtection, recheckQuitStopTargets } = await import('../src/components/quitGuardSessions.js');
    const { renderQuitSessions } = await import('../src/components/QuitSessionList.js');
    const { QuitGuardModal } = h.evalMod(path.join(WEB_SRC, 'components/QuitGuardModal.tsx'), {
      '@stelaxis/ui': { Modal: 'Modal', Button: 'Button', Badge: 'Badge' },
      '../lib/toast.js': { useToast: () => ({ toast: (...a: unknown[]) => toasts.push(a) }) },
      '../lib/desktopBridge.js': {
        cancelDesktopQuit: async () => {}, confirmDesktopQuit: async () => { confirmCalls += 1; },
        getDesktopQuitRequest: () => 'req-1', validateDesktopQuitRequest: async () => true,
        onDesktopQuitRequested: async (fn: () => void) => { quitHandler = fn; return () => { quitHandler = null; }; },
      },
      '../lib/api.js': {
        apiFetch: async (url: string) => {
          if (url === '/api/core/health') return { ok: true, runsActive: 0 };
          if (url === '/api/core/compute/sessions?fresh=1') return { complete: true, sessions: [session], errors: [] };
          if (url === '/api/core/compute/stop') throw new Error('provider 503');
          throw new Error(`unexpected ${url}`);
        },
      },
      './quitGuardCheck.js': { createQuitGuardController },
      './quitGuardSessions.js': { getQuitSessionProtection, recheckQuitStopTargets },
      './QuitSessionList.js': { renderQuitSessions },
    }) as { QuitGuardModal: CompFn };
    const draw = () => h.render(() => h.jsx(QuitGuardModal, {})) as VNode;
    const flushMicro = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
    try {
      draw(); await flushMicro();
      quitHandler?.(); await flushMicro();
      let tree = draw();
      expect(tree.props.open).toBe(true);
      const stopBtn = findNodes(tree, (n) => n.type === 'Button' && textOf(n) === '全部停卡并退出')[0]!;
      await (stopBtn.props.onClick as () => Promise<void>)();
      await flushMicro();
      tree = draw();
      expect([tree.props.open, confirmCalls, toasts.length]).toEqual([true, 0, 0]);
      const alerts = findNodes(tree, (n) => n.props.role === 'alert');
      expect(alerts.map(textOf).join(' ')).toContain('停卡失败，已中止退出以防漏卡计费 · provider 503');
      vi.advanceTimersByTime(30_000);
      const after = draw();
      expect(after.props.open).toBe(true);
      expect(findNodes(after, (n) => n.props.role === 'alert').map(textOf).join(' ')).toContain('provider 503');
    } finally { h.unmount(); }
  });
});
