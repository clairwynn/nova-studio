import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryObserver, type QueryObserverOptions } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SettingsField } from '@stelaxis/plugin-sdk';
import * as hostDiscovery from '../src/lib/hostDiscovery.js';
import { createTreeHarness, deferred, findNodes, textOf, tick, type CompFn, type Dict, type VNode } from './v31-doc01-harness.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC = path.resolve(HERE, '../src');
const UI_SRC = path.resolve(HERE, '../../../packages/ui/src');

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('Doc 01 §2: ShellFeedback copy hygiene, AppShell layout & SidebarVisitor preservation', () => {
  it('never hijacks contextmenu, skips nested interactive controls, respects IME, and debounces SSE reconnect bar', async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, ((e: unknown) => void)[]>();
    const writes: string[] = [];
    const toasts: unknown[][] = [];
    class FakeElement {
      dataset: Record<string, string>;
      private map: Record<string, FakeElement | null>;
      constructor(copy?: string, map: Record<string, FakeElement | null> = {}) {
        this.dataset = copy ? { stelaxisCopy: copy } : {};
        this.map = map;
      }
      closest(sel: string) { return this.map[sel] ?? null; }
    }
    class FakeKeyboardEvent {
      defaultPrevented = false;
      key: string; keyCode: number; repeat = false; isComposing: boolean; altKey = false; ctrlKey = false; metaKey = false; target: unknown;
      preventDefault() { this.defaultPrevented = true; }
      constructor(key: string, target: unknown, extra: Partial<FakeKeyboardEvent> = {}) {
        this.key = key; this.target = target; this.keyCode = extra.keyCode ?? 0; this.isComposing = Boolean(extra.isComposing);
      }
    }
    vi.stubGlobal('Element', FakeElement);
    vi.stubGlobal('KeyboardEvent', FakeKeyboardEvent);
    vi.stubGlobal('document', {
      addEventListener: (t: string, fn: (e: unknown) => void) => listeners.set(t, [...(listeners.get(t) ?? []), fn]),
      removeEventListener: (t: string, fn: (e: unknown) => void) => listeners.set(t, (listeners.get(t) ?? []).filter((f) => f !== fn)),
    });
    vi.stubGlobal('window', { setTimeout, clearTimeout, getSelection: () => ({ toString: () => '' }) });
    vi.stubGlobal('navigator', { clipboard: { writeText: async (txt: string) => { writes.push(txt); } } });

    const h = createTreeHarness();
    const { ShellFeedback } = h.evalMod(path.join(WEB_SRC, 'components/ShellFeedback.tsx'), {
      '../lib/toast.js': { useToast: () => ({ toast: (...a: unknown[]) => toasts.push(a) }) },
    }) as { ShellFeedback: CompFn };
    let connected = false;
    const draw = () => h.render(() => h.jsx(ShellFeedback, { connected }));
    try {
      expect(draw()).toBeNull();
      expect(listeners.has('contextmenu')).toBe(false);
      vi.advanceTimersByTime(750);
      expect(textOf(draw())).toContain('正在重新连接本机服务');
      connected = true;
      expect(draw()).toBeNull();

      const copyHost = new FakeElement('run-123');
      const ctrlSel = 'button,a,input,select,textarea,[role=button],[contenteditable=true]';
      const nestedBtn = new FakeElement(undefined, { '[data-stelaxis-copy]': copyHost, [ctrlSel]: new FakeElement() });
      const plainSpan = new FakeElement(undefined, { '[data-stelaxis-copy]': copyHost });

      listeners.get('click')?.forEach((fn) => fn({ defaultPrevented: false, button: 0, target: nestedBtn, preventDefault: () => {} }));
      expect(writes).toEqual([]);
      listeners.get('click')?.forEach((fn) => fn({ defaultPrevented: false, button: 0, target: plainSpan, preventDefault: () => {} }));
      await Promise.resolve();
      expect(writes).toEqual(['run-123']);
      expect(toasts.at(-1)).toEqual(['success', '已复制']);

      listeners.get('keydown')?.forEach((fn) => fn(new FakeKeyboardEvent('Enter', plainSpan, { keyCode: 229 })));
      listeners.get('keydown')?.forEach((fn) => fn(new FakeKeyboardEvent('Enter', plainSpan, { isComposing: true })));
      expect(writes).toEqual(['run-123']);
      listeners.get('keydown')?.forEach((fn) => fn(new FakeKeyboardEvent(' ', plainSpan)));
      await Promise.resolve();
      expect(writes).toEqual(['run-123', 'run-123']);
    } finally { h.unmount(); }
  });

  it('preserves AppShell transition-[width], flex-col nav, non-Flame train icon, and lazy SidebarVisitor space gating', () => {
    const shellSrc = fs.readFileSync(path.join(WEB_SRC, 'components/AppShell.tsx'), 'utf8');
    const visitorSrc = fs.readFileSync(path.join(WEB_SRC, 'components/SidebarVisitor.tsx'), 'utf8');
    const visitorCss = fs.readFileSync(path.join(WEB_SRC, 'components/SidebarVisitor.css'), 'utf8');
    expect(shellSrc).toContain('transition-[width]');
    expect(shellSrc).not.toContain('transition-all');
    expect(shellSrc).toContain('flex-1 flex flex-col');
    expect(shellSrc).toContain("'SlidersHorizontal'");
    expect(shellSrc).not.toContain("'Flame'");
    expect(shellSrc).toContain("React.lazy(() => import('./SidebarVisitor.js')");
    expect(visitorSrc).toContain('gemini-07-celebrate.png');
    expect(visitorSrc).toContain('gpt-04-happy.png');
    expect(visitorSrc).toContain('CC BY-NC-SA 4.0');
    expect(visitorCss).toContain('orbit-pop.woff');

    vi.stubGlobal('window', {
      innerWidth: 1280, addEventListener: () => {}, removeEventListener: () => {},
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    });
    const h = createTreeHarness();
    const { AppShell } = h.evalMod(path.join(WEB_SRC, 'components/AppShell.tsx'), {
      '../../package.json': { version: '3.1.0' },
      'react-router-dom': { Link: 'Link', useLocation: () => ({ pathname: '/' }), useNavigate: () => () => {} },
      '@tanstack/react-query': { useQuery: () => ({ data: { scopes: [] } }) },
      '@stelaxis/ui': { StatusDot: 'StatusDot', cn: (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' '), hasActiveOverlay: () => false, hasLockedOverlay: () => false },
      '../lib/api.js': { apiFetch: async () => ({ scopes: [] }) },
      '../lib/desktopBridge.js': { closeOrHideWindow: async () => {}, isTauriDesktop: () => false, minimizeWindow: async () => {}, setCloseToTray: async () => {}, toggleMaximizeWindow: async () => {} },
      '../lib/eventStream.js': { useEventStream: () => ({ connected: true }) },
      '../lib/hostDiscovery.js': hostDiscovery,
      '../lib/pluginHost.js': { PluginTopbarSlot: 'PluginTopbarSlot' },
      '../lib/useSidebarIcons.js': { useSidebarIcons: () => () => 'Icon' },
      '../lib/shellNavigation.js': { ...hostDiscovery, shortcutDestination: () => undefined, spotlightDestinations: () => [] },
      '../lib/theme.js': { useTheme: () => ({ resolved: 'light', setMode: () => {} }) },
      './QuitGuardEntry.js': { QuitGuardEntry: () => null },
      './ShellFeedback.js': { ShellFeedback: () => null },
    }) as { AppShell: CompFn };
    const draw = () => h.render(() => h.jsx(AppShell, { plugins: [], host: { navigate: () => {} }, onScanPlugins: () => {}, children: 'x' }));
    try {
      const tree = draw();
      const rootDiv = tree as VNode;
      const versionSpan = findNodes(tree, (n) => n.props['data-shell-version'] === true)[0]!;
      const navNode = findNodes(tree, (n) => n.type === 'nav')[0]!;
      const versionTarget = {};
      (versionSpan.props.ref as { current: unknown }).current = versionTarget;
      let gap = 50;
      (navNode.props.ref as { current: unknown }).current = {
        scrollHeight: 600, clientHeight: 600,
        lastElementChild: {
          getBoundingClientRect: () => ({ top: 300 + gap }),
          previousElementSibling: { getBoundingClientRect: () => ({ bottom: 300 }) },
        },
      };
      const click7 = () => {
        for (let i = 0; i < 7; i++) {
          const ev = { isTrusted: true, target: versionTarget, button: 0, pointerType: 'mouse', isPrimary: true, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, pointerId: 1, timeStamp: i * 100, clientX: 10, clientY: 10 };
          (rootDiv.props.onPointerDownCapture as (e: unknown) => void)({ ...ev, buttons: 1 });
          (versionSpan.props.onPointerUp as (e: unknown) => void)({ ...ev, buttons: 0 });
        }
      };
      click7();
      expect(findNodes(draw(), (n) => n.type === 'LazyComponent' && n.props.visitor === 'gemini')).toHaveLength(0);
      gap = 90;
      click7();
      expect(findNodes(draw(), (n) => n.type === 'LazyComponent' && n.props.visitor === 'gemini')).toHaveLength(1);
    } finally { h.unmount(); }
  });
});

describe('Doc 01 §2: SettingsPage Ctrl+S & per-scope busy; DashboardPage stale-while-revalidate', () => {
  it('saves focused dirty scope via page-level Ctrl+S and disables only the busy scope button', async () => {
    const keyListeners: ((e: unknown) => void)[] = [];
    let overlayOpen = false;
    vi.stubGlobal('document', {
      addEventListener: (_t: string, fn: (e: unknown) => void) => keyListeners.push(fn),
      removeEventListener: (_t: string, fn: (e: unknown) => void) => { const i = keyListeners.indexOf(fn); if (i >= 0) keyListeners.splice(i, 1); },
    });
    const putA = deferred<{ values: Dict }>();
    const puts: string[] = [];
    const field: SettingsField = { key: 'url', label: '地址', type: 'text' };
    const scopes = [
      { scope: 'alpha', title: 'Alpha', description: '', fields: [field], values: { url: 'a1' } },
      { scope: 'beta', title: 'Beta', description: '', fields: [field], values: { url: 'b1' } },
    ];
    const h = createTreeHarness();
    const uiBase = h.evalMod(path.join(UI_SRC, 'components.tsx'), { './overlays.js': { hasActiveOverlay: () => overlayOpen } });
    const schemaMod = h.evalMod(path.join(UI_SRC, 'schemaForm.tsx'), { './components.js': uiBase, './InfoTooltip.js': { InfoTooltip: () => null } });
    const { SettingsPage } = h.evalMod(path.join(WEB_SRC, 'pages/SettingsPage.tsx'), {
      '@tanstack/react-query': { useQueryClient: () => ({ cancelQueries: async () => {}, setQueryData: () => {} }), useQuery: () => ({ data: { scopes }, isLoading: false, isError: false, refetch: () => {} }) },
      '@stelaxis/ui': { ...uiBase, ...schemaMod, InfoTooltip: () => null, hasActiveOverlay: () => overlayOpen },
      '../lib/api.js': { apiFetch: async (url: string) => { puts.push(url); return url.endsWith('alpha') ? putA.promise : { values: { url: 'b2' } }; } },
      '../lib/desktopBridge.js': { backgroundNotificationsEnabled: () => false, isTauriDesktop: () => false, pickDirectory: async () => null, pickFile: async () => null, setBackgroundNotifications: async () => false },
      '../lib/theme.js': { useTheme: () => ({ setMode: () => {} }) },
      '../lib/toast.js': { useToast: () => ({ toast: () => {} }) },
    }) as { SettingsPage: CompFn };
    const draw = () => h.render(() => h.jsx(SettingsPage, {}));
    const pressCtrlS = () => keyListeners.forEach((fn) => fn({
      key: 's', ctrlKey: true, defaultPrevented: false, isComposing: false, keyCode: 0,
      repeat: false, altKey: false, shiftKey: false, metaKey: false, preventDefault: () => {},
    }));
    try {
      let tree = draw();
      const inputs = findNodes(tree, (n) => n.type === 'input');
      (inputs[0]!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'a2' } });
      (inputs[1]!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'b2' } });
      tree = draw();

      overlayOpen = true;
      pressCtrlS();
      expect(puts).toEqual([]);
      overlayOpen = false;

      pressCtrlS();
      await tick();
      tree = draw();
      expect(puts).toEqual(['/api/core/settings/alpha']);
      const saveBtns = findNodes(tree, (n) => n.type === 'button' && /保存/.test(textOf(n)));
      expect([saveBtns[0]!.props.disabled, saveBtns[1]!.props.disabled]).toEqual([true, false]);

      const cards = findNodes(tree, (n) => typeof n.props.onFocusCapture === 'function');
      (cards[1]!.props.onFocusCapture as () => void)();
      pressCtrlS();
      await tick();
      expect(puts).toEqual(['/api/core/settings/alpha', '/api/core/settings/beta']);
      putA.resolve({ values: { url: 'a2' } });
      await tick();
    } finally { h.unmount(); }
  });

  it('shows — on first DashboardPage business load and retains previous values across SSE refetch without flashing 未知', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: Infinity } } });
    const firstBiz = deferred<{ balanceCu: number; cachedBytes: number; queuedCount: number }>();
    const secondBiz = deferred<{ balanceCu: number; cachedBytes: number; queuedCount: number }>();
    let bizCalls = 0;
    const h = createTreeHarness();
    const useQuery = (options: QueryObserverOptions<unknown, Error>) => {
      const obsRef = h.react.useRef<QueryObserver<unknown, Error> | null>(null);
      const defaulted = qc.defaultQueryOptions(options);
      obsRef.current ??= new QueryObserver(qc, defaulted);
      const [, bump] = h.react.useState(0);
      h.react.useEffect(() => {
        obsRef.current!.setOptions(defaulted, { listeners: false });
        return obsRef.current!.subscribe(() => bump((n) => n + 1));
      }, [JSON.stringify(defaulted.queryKey), Boolean(defaulted.enabled)]);
      return obsRef.current.getOptimisticResult(defaulted);
    };
    const { DashboardPage } = h.evalMod(path.join(WEB_SRC, 'pages/DashboardPage.tsx'), {
      'react-router-dom': { useNavigate: () => () => {} },
      '@tanstack/react-query': { useQuery },
      '@stelaxis/ui': new Proxy({}, { get: (_t, p) => String(p) }),
      '../components/LegacyHistory.js': { LegacyHistory: () => null },
      '../lib/hostDiscovery.js': hostDiscovery,
      '../lib/api.js': {
        apiFetch: async (url: string) => {
          if (url === '/api/core/health') return { ok: true, runsActive: 0 };
          if (url.startsWith('/api/core/runs')) return { runs: [] };
          if (url === '/api/core/capabilities') return {
            computeProviders: [{ id: 'c1', displayName: 'C1' }], trainingEngines: [],
            storageProviders: [{ id: 's1', displayName: 'S1' }], workflowPorts: [{ id: 'w1' }],
          };
          if (url === '/api/core/dashboard') return ++bizCalls === 1 ? firstBiz.promise : secondBiz.promise;
          throw new Error(`unexpected ${url}`);
        },
      },
    }) as { DashboardPage: CompFn };
    const draw = () => h.render(() => h.jsx(DashboardPage, { plugins: [] }));
    const pill = (tree: unknown, label: string) => textOf(findNodes(tree, (n) => n.type === 'button' && textOf(n).includes(label))[0]);
    try {
      draw(); await tick(); draw(); await tick();
      const loadingTree = draw();
      expect(pill(loadingTree, '算力')).toContain('—');
      expect(pill(loadingTree, '算力')).not.toContain('未知');
      expect(findNodes(loadingTree, (n) => n.type === 'MetricCard' && n.props.label === '算力池')[0]!.props.value).toBe('—');

      firstBiz.resolve({ balanceCu: 42, cachedBytes: 1048576, queuedCount: 2 });
      await tick();
      const readyTree = draw();
      expect(pill(readyTree, '算力')).toContain('42 CU');
      expect(pill(readyTree, '缓存')).toContain('1 MiB');
      expect(pill(readyTree, '队列')).toContain('2 排队');

      void qc.invalidateQueries({ queryKey: ['dashboard-business'] });
      await tick();
      const refetchTree = draw();
      expect(bizCalls).toBe(2);
      expect(pill(refetchTree, '算力')).toContain('42 CU');
      expect(pill(refetchTree, '算力')).not.toContain('未知');
      secondBiz.resolve({ balanceCu: 39, cachedBytes: 2097152, queuedCount: 1 });
      await tick();
      expect(pill(draw(), '算力')).toContain('39 CU');
    } finally { h.unmount(); qc.clear(); }
  });
});
