import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import type { SettingsField } from '@stelaxis/plugin-sdk';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

interface VNode { type: unknown; props?: Record<string, unknown> }
interface ListenerEntry { fn: (e: MockEvent) => void; capture: boolean }
interface MockEvent {
  key?: string; keyCode?: number; isComposing?: boolean; repeat?: boolean;
  altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean;
  defaultPrevented: boolean; propagationStopped: boolean; immediateStopped: boolean;
  target?: unknown; currentTarget?: unknown; relatedTarget?: unknown; clientX?: number;
  preventDefault: () => void; stopPropagation: () => void; stopImmediatePropagation: () => void;
}

const isVNode = (v: unknown): v is VNode => typeof v === 'object' && v !== null && 'type' in v;
const textOf = (n: unknown): string => (typeof n === 'string' || typeof n === 'number' ? String(n) : Array.isArray(n) ? n.map(textOf).join('') : isVNode(n) ? textOf(n.props?.children) : '');

function makeEvent(init: Partial<MockEvent> = {}): MockEvent {
  const evt: MockEvent = {
    defaultPrevented: false, propagationStopped: false, immediateStopped: false,
    preventDefault() { evt.defaultPrevented = true; },
    stopPropagation() { evt.propagationStopped = true; },
    stopImmediatePropagation() { evt.propagationStopped = true; evt.immediateStopped = true; },
    ...init,
  };
  return evt;
}

function createEventBus() {
  const map = new Map<string, ListenerEntry[]>();
  return {
    addEventListener(type: string, fn: (e: MockEvent) => void, capture = false) { map.set(type, [...(map.get(type) ?? []), { fn, capture: Boolean(capture) }]); },
    removeEventListener(type: string, fn: (e: MockEvent) => void, capture = false) { const l = map.get(type); if (l) map.set(type, l.filter((e) => !(e.fn === fn && e.capture === Boolean(capture)))); },
    dispatch(type: string, event: MockEvent) {
      const list = [...(map.get(type) ?? [])];
      for (const phase of [true, false] as const) {
        for (const entry of list) { if (entry.capture === phase) { entry.fn(event); if (event.immediateStopped) return event; } }
        if (event.propagationStopped) return event;
      }
      return event;
    },
  };
}

function findNodes(root: unknown, pred: (node: VNode) => boolean): VNode[] {
  const out: VNode[] = [];
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (!isVNode(n)) return;
    if (pred(n)) out.push(n);
    walk(n.props?.children);
  };
  walk(root);
  return out;
}

function createRuntime() {
  const states: unknown[] = [];
  const memos: { deps: unknown[] | undefined; value: unknown }[] = [];
  const effectDeps: (unknown[] | undefined)[] = [];
  const cleanups: ((() => void) | undefined)[] = [];
  let [si, mi, ei, idSeq] = [0, 0, 0, 0];
  let pending: (() => void)[] = [];
  const changed = (a: unknown[] | undefined, b: unknown[] | undefined) => !a || !b || a.length !== b.length || b.some((v, i) => !Object.is(v, a[i]));
  const react = {
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const k = si++;
      if (!(k in states)) states[k] = typeof init === 'function' ? (init as () => T)() : init;
      return [states[k] as T, (v) => { states[k] = typeof v === 'function' ? (v as (p: T) => T)(states[k] as T) : v; }];
    },
    useRef<T>(init: T): { current: T } { return react.useState({ current: init })[0]; },
    useId(): string { return react.useState(() => `:r${idSeq++}:`)[0]; },
    useMemo<T>(factory: () => T, deps?: unknown[]): T { const k = mi++; if (!memos[k] || changed(memos[k]?.deps, deps)) memos[k] = { deps, value: factory() }; return memos[k]!.value as T; },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T { return react.useMemo(() => fn, deps); },
    useEffect(fn: () => void | (() => void), deps?: unknown[]): void {
      const k = ei++;
      if (changed(effectDeps[k], deps)) { effectDeps[k] = deps; pending.push(() => { cleanups[k]?.(); const c = fn(); cleanups[k] = typeof c === 'function' ? c : undefined; }); }
    },
  };
  const jsx = (type: unknown, props?: Record<string, unknown>): VNode => ({ type, props });
  const cache = new Map<string, Record<string, unknown>>();
  const load = (file: string): Record<string, unknown> => {
    if (cache.has(file)) return cache.get(file)!;
    const code = ts.transpileModule(fs.readFileSync(path.join(SRC_DIR, file), 'utf8'), {
      fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    }).outputText;
    const mod: Record<string, unknown> = {};
    cache.set(file, mod);
    const req = (id: string): unknown => {
      if (id === 'react') return { __esModule: true, default: react, ...react, useLayoutEffect: react.useEffect };
      if (id === 'react-dom') return { createPortal: (node: unknown) => node };
      if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
      if (id === 'lucide-react') return { X: 'X', FolderOpen: 'FolderOpen' };
      if (id === './components.js') return load('components.tsx');
      if (id === './overlays.js') return load('overlays.tsx');
      if (id === './InfoTooltip.js') return load('InfoTooltip.tsx');
      throw new Error(`unexpected require: ${id}`);
    };
    (new Function('exports', 'require', code) as (e: Record<string, unknown>, r: (id: string) => unknown) => void)(mod, req);
    return mod;
  };
  const render = (fn: () => unknown) => { si = 0; mi = 0; ei = 0; pending = []; const tree = fn(); for (const run of pending) run(); return tree; };
  const unmount = () => { for (let i = 0; i < cleanups.length; i += 1) { cleanups[i]?.(); cleanups[i] = undefined; } };
  return { load, render, unmount };
}

function withMockDom<T>(fn: (win: ReturnType<typeof createEventBus>, doc: ReturnType<typeof createEventBus> & { activeElement: unknown }) => T): T {
  const win = createEventBus();
  const doc = Object.assign(createEventBus(), { activeElement: null as unknown, documentElement: { clientWidth: 1280, clientHeight: 800 } });
  const g = globalThis as Record<string, unknown>;
  const [prevWin, prevDoc] = [g.window, g.document];
  g.window = Object.assign(win, { innerWidth: 1280, innerHeight: 800 });
  g.document = doc;
  try { return fn(win, doc); } finally {
    if (prevWin === undefined) delete g.window; else g.window = prevWin;
    if (prevDoc === undefined) delete g.document; else g.document = prevDoc;
  }
}

describe('InfoTooltip keyboard focus/blur/Escape & Modal Esc isolation', () => {
  it('opens on focus, links aria-describedby, stops Escape before Modal, and handles blur/click', () => {
    withMockDom((win, doc) => {
      const [tipRt, modalRt] = [createRuntime(), createRuntime()];
      const { InfoTooltip } = tipRt.load('InfoTooltip.tsx') as { InfoTooltip: (p: Record<string, unknown>) => VNode };
      const { Modal } = modalRt.load('components.tsx') as { Modal: (p: Record<string, unknown>) => VNode };
      let modalCloses = 0;
      const renderTip = () => tipRt.render(() => InfoTooltip({ content: '气泡说明正文', label: '帮助' })) as VNode;

      modalRt.render(() => Modal({ open: true, title: '测试弹窗', onClose: () => { modalCloses += 1; }, children: 'body' }));
      let tip = renderTip();
      (tip.props?.ref as { current: unknown }).current = { contains: (target: unknown) => target === 'inside-child' };
      expect(findNodes(tip, (n) => n.props?.role === 'tooltip')).toHaveLength(0);

      (tip.props?.onFocus as () => void)();
      tip = renderTip();
      const btn = findNodes(tip, (n) => n.type === 'button')[0]!;
      const bubble = findNodes(tip, (n) => n.props?.role === 'tooltip')[0]!;
      expect([btn.props?.['aria-expanded'], btn.props?.['aria-describedby'], textOf(bubble)]).toEqual([true, bubble.props?.id, '气泡说明正文']);
      expect((bubble.props?.style as Record<string, unknown>).background).toBe('var(--stelaxis-surface-elevated)');

      const esc1 = win.dispatch('keydown', makeEvent({ key: 'Escape' }));
      expect([esc1.defaultPrevented, esc1.propagationStopped, esc1.immediateStopped, modalCloses]).toEqual([true, true, true, 0]);
      expect(findNodes(renderTip(), (n) => n.props?.role === 'tooltip')).toHaveLength(0);
      win.dispatch('keydown', makeEvent({ key: 'Escape' }));
      expect(modalCloses).toBe(1);

      (renderTip().props?.onFocus as () => void)();
      tip = renderTip();
      (tip.props?.onBlur as (e: MockEvent) => void)(makeEvent({ relatedTarget: 'inside-child' }));
      expect(findNodes(renderTip(), (n) => n.props?.role === 'tooltip')).toHaveLength(1);
      (tip.props?.onBlur as (e: MockEvent) => void)(makeEvent({ relatedTarget: 'outside' }));
      expect(findNodes(renderTip(), (n) => n.props?.role === 'tooltip')).toHaveLength(0);

      (findNodes(renderTip(), (n) => n.type === 'button')[0]!.props?.onClick as (e: MockEvent) => void)(makeEvent());
      expect(findNodes(renderTip(), (n) => n.props?.role === 'tooltip')).toHaveLength(1);
      (renderTip().props?.onMouseLeave as () => void)();
      expect(findNodes(renderTip(), (n) => n.props?.role === 'tooltip')).toHaveLength(1);
      doc.dispatch('mousedown', makeEvent({ target: 'outside-node' }));
      expect(findNodes(renderTip(), (n) => n.props?.role === 'tooltip')).toHaveLength(0);
      tipRt.unmount(); modalRt.unmount();
    });
  });
});

describe('Modal & InspectorDrawer closeDisabled, Esc & safe Enter guards', () => {
  it('locks close on closeDisabled and blocks dangerous Enter on IME/controls/tooltip targets', () => {
    withMockDom((win, doc) => {
      const rt = createRuntime();
      const { Modal } = rt.load('components.tsx') as { Modal: (p: Record<string, unknown>) => VNode };
      let [closes, confirms] = [0, 0];
      const locked = rt.render(() => Modal({
        open: true, title: '危险执行', closeDisabled: true,
        onClose: () => { closes += 1; }, onConfirm: () => { confirms += 1; }, children: 'busy',
      })) as VNode;
      (locked.props?.onMouseDown as (e: MockEvent) => void)(makeEvent({ target: 'bg', currentTarget: 'bg' }));
      const closeBtn = findNodes(locked, (n) => n.props?.['aria-label'] === '关闭弹窗')[0]!;
      (closeBtn.props?.onClick as () => void)();
      win.dispatch('keydown', makeEvent({ key: 'Escape' }));
      win.dispatch('keydown', makeEvent({ key: 'Enter' }));
      expect([closes, confirms, closeBtn.props?.disabled]).toEqual([0, 0, true]);

      rt.render(() => Modal({
        open: true, title: '确认弹窗', closeDisabled: false, confirmDisabled: false,
        onClose: () => { closes += 1; }, onConfirm: () => { confirms += 1; }, children: 'ok',
      }));
      for (const ev of [
        { key: 'Enter', isComposing: true }, { key: 'Enter', keyCode: 229 }, { key: 'Enter', repeat: true },
        { key: 'Enter', ctrlKey: true }, { key: 'Enter', target: { tagName: 'TEXTAREA' } },
        { key: 'Enter', target: { tagName: 'BUTTON' } }, { key: 'Enter', target: { tagName: 'SELECT' } },
        { key: 'Enter', target: { closest: (sel: string) => (sel.includes('tooltip') ? {} : null) } },
      ]) win.dispatch('keydown', makeEvent(ev));
      doc.activeElement = { isContentEditable: true };
      win.dispatch('keydown', makeEvent({ key: 'Enter', target: { tagName: 'DIV' } }));
      expect(confirms).toBe(0);

      doc.activeElement = { tagName: 'INPUT' };
      win.dispatch('keydown', makeEvent({ key: 'Enter', target: { tagName: 'INPUT' } }));
      win.dispatch('keydown', makeEvent({ key: 'Escape', defaultPrevented: true }));
      expect([confirms, closes]).toEqual([1, 0]);
      win.dispatch('keydown', makeEvent({ key: 'Escape' }));
      expect(closes).toBe(1);
      rt.unmount();

      const drawerRt = createRuntime();
      const { InspectorDrawer } = drawerRt.load('components.tsx') as { InspectorDrawer: (p: Record<string, unknown>) => VNode };
      let drawerCloses = 0;
      drawerRt.render(() => InspectorDrawer({ open: true, title: '抽屉', onClose: () => { drawerCloses += 1; }, children: 'x' }));
      win.dispatch('keydown', makeEvent({ key: 'Escape', defaultPrevented: true }));
      expect(drawerCloses).toBe(0);
      win.dispatch('keydown', makeEvent({ key: 'Escape' }));
      expect(drawerCloses).toBe(1);
      drawerRt.unmount();
    });
  });
});

describe('StepWizard, MetricSparkline & SchemaForm interactive state flows', () => {
  it('supports StepWizard click-back, blocks future/disabled steps, supports allowJumpForward and keyboard focus', () => {
    const rt = createRuntime();
    const { StepWizard } = rt.load('StepWizard.tsx') as { StepWizard: (p: Record<string, unknown>) => VNode };
    const steps = [{ id: 'a', label: '步骤A' }, { id: 'b', label: '步骤B' }, { id: 'c', label: '步骤C' }];
    const [clicked, focused] = [[] as number[], [] as number[]];
    const btns = findNodes(rt.render(() => StepWizard({ steps, activeStep: 2, onStepChange: (i: number) => clicked.push(i) })), (n) => n.type === 'button');
    btns.forEach((b, i) => (b.props?.ref as (el: unknown) => void)({ focus: () => focused.push(i) }));
    (btns[0]!.props?.onClick as () => void)();
    (btns[2]!.props?.onClick as () => void)();
    (btns[0]!.props?.onKeyDown as (e: MockEvent) => void)(makeEvent({ key: 'ArrowRight' }));
    (btns[1]!.props?.onKeyDown as (e: MockEvent) => void)(makeEvent({ key: 'Home' }));
    expect([clicked, focused]).toEqual([[0], [1, 0]]);

    const midBtns = findNodes(rt.render(() => StepWizard({ steps, activeStep: 1, onStepChange: (i: number) => clicked.push(i) })), (n) => n.type === 'button');
    expect([midBtns[0]!.props?.disabled, midBtns[1]!.props?.disabled, midBtns[2]!.props?.disabled]).toEqual([false, true, true]);
    (midBtns[2]!.props?.onClick as () => void)();
    const jumpBtns = findNodes(rt.render(() => StepWizard({ steps: [{ ...steps[0]!, disabled: true }, steps[1]!, steps[2]!], activeStep: 1, allowJumpForward: true, onStepChange: (i: number) => clicked.push(i) })), (n) => n.type === 'button');
    expect([jumpBtns[0]!.props?.disabled, jumpBtns[2]!.props?.disabled]).toEqual([true, false]);
    (jumpBtns[2]!.props?.onClick as () => void)();
    expect(clicked).toEqual([0, 2]);
  });

  it('updates MetricSparkline readings via keyboard navigation, mouse hover, and handles shrinking series', () => {
    const rt = createRuntime();
    const { MetricSparkline } = rt.load('MetricSparkline.tsx') as { MetricSparkline: (p: Record<string, unknown>) => VNode };
    const firstX = vi.fn(() => 1);
    let pts = [{ get x() { return firstX(); }, y: 1.5 }, { x: 2, y: 0.75 }, { x: 3, y: 0.25 }];
    const renderSpark = () => rt.render(() => MetricSparkline({ points: pts, valueFormatter: (y: number) => `v=${y}` })) as VNode;

    expect(renderSpark().props?.['aria-label']).toContain('最新值 v=0.25');
    const geometryReads = firstX.mock.calls.length;
    (renderSpark().props?.onFocus as () => void)();
    expect(renderSpark().props?.['aria-label']).toContain('第 3 点 v=0.25');
    (renderSpark().props?.onKeyDown as (e: MockEvent) => void)(makeEvent({ key: 'ArrowLeft' }));
    expect(renderSpark().props?.['aria-label']).toContain('第 2 点 v=0.75');
    (renderSpark().props?.onKeyDown as (e: MockEvent) => void)(makeEvent({ key: 'Home' }));
    expect(renderSpark().props?.['aria-label']).toContain('第 1 点 v=1.5');
    (renderSpark().props?.onBlur as () => void)();
    expect(renderSpark().props?.['aria-label']).toContain('最新值 v=0.25');
    (renderSpark().props?.onMouseMove as (e: { clientX: number; currentTarget: { getBoundingClientRect: () => { left: number; width: number } } }) => void)({
      clientX: 230, currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 240 }) },
    });
    expect(renderSpark().props?.['aria-label']).toContain('第 3 点 v=0.25');
    expect(firstX).toHaveBeenCalledTimes(geometryReads);
    pts = [{ x: 1, y: 1.5 }];
    expect(renderSpark().props?.['aria-label']).toContain('最新值 v=1.5');
    (renderSpark().props?.onKeyDown as (e: MockEvent) => void)(makeEvent({ key: 'ArrowLeft' }));
    expect(renderSpark().props?.['aria-label']).toContain('第 1 点 v=1.5');
  });

  it('preserves SchemaForm __REDACTED__ clear/undo/restore flow and number field parsing', () => {
    const rt = createRuntime();
    const { SchemaForm } = rt.load('schemaForm.tsx') as { SchemaForm: (p: Record<string, unknown>) => VNode };
    const fields: SettingsField[] = [
      { key: 'token', label: 'HF Token', type: 'password', secret: true },
      { key: 'limit', label: '超时（秒）', type: 'number', defaultValue: 30 },
      { key: 'enabled', label: '启用定时', type: 'boolean', defaultValue: false },
    ];
    let values: Record<string, unknown> = { token: '__REDACTED__', limit: 30 };
    const changes: unknown[] = [];
    const renderForm = () => rt.render(() => SchemaForm({
      fields, values, onChange: (k: string, v: unknown) => { changes.push([k, v]); values = { ...values, [k]: v }; },
    })) as VNode;

    (findNodes(renderForm(), (n) => n.props?.type === 'password')[0]!.props?.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'abc' } });
    (findNodes(renderForm(), (n) => n.props?.type === 'password')[0]!.props?.onChange as (e: { target: { value: string } }) => void)({ target: { value: '' } });
    expect(changes.slice(-2)).toEqual([['token', 'abc'], ['token', '__REDACTED__']]);
    (findNodes(renderForm(), (n) => typeof n.props?.onClick === 'function' && textOf(n) === '清除')[0]!.props?.onClick as () => void)();
    expect(changes.at(-1)).toEqual(['token', '']);
    (findNodes(renderForm(), (n) => typeof n.props?.onClick === 'function' && textOf(n) === '撤销清除')[0]!.props?.onClick as () => void)();
    expect(changes.at(-1)).toEqual(['token', '__REDACTED__']);
    const number = () => findNodes(renderForm(), (n) => n.props?.inputMode === 'decimal')[0]!;
    const type = (value: string) =>
      (number().props?.onChange as (e: { target: { value: string } }) => void)({ target: { value } });
    type('-');
    expect(number().props?.value).toBe('-');
    expect(values.limit).toBe(30);
    type('-.');
    expect(number().props?.value).toBe('-.');
    type('-.5');
    expect(values.limit).toBe(-0.5);
    expect(number().props?.value).toBe('-.5');
    (number().props?.onBlur as () => void)();
    expect(number().props?.value).toBe('-0.5');
    type('120.');
    expect(number().props?.value).toBe('120.');
    type('');
    expect(changes.slice(-2)).toEqual([['limit', 120], ['limit', null]]);

    const toggle = findNodes(renderForm(), (n) => n.props?.ariaLabel === '启用定时')[0]!;
    const label = findNodes(renderForm(), (n) => n.type === 'label' && textOf(n) === '启用定时')[0]!;
    expect(toggle.props?.id).toBe(label.props?.htmlFor);
    expect(toggle.props?.id).toBeTruthy();
  });
});

it('keeps terminal rows bounded and preserves the visible log while older rows are trimmed', () => {
  const rt = createRuntime();
  const { TerminalLog } = rt.load('TerminalLog.tsx') as { TerminalLog: (props: Record<string, unknown>) => VNode };
  let lines = Array.from({ length: 10_000 }, (_, i) => ({ seq: i + 1, message: `log-${i + 1}` }));
  const render = () => rt.render(() => TerminalLog({ lines })) as VNode;
  const visible = (tree: VNode) => findNodes(tree, n => n.props?.role === 'listitem');
  let tree = render();
  expect(visible(tree).length).toBeLessThanOrEqual(26);
  expect(textOf(visible(tree).at(-1))).toBe('log-10000');

  let position = 0;
  const element = {
    clientHeight: 360,
    scrollHeight: 200_000,
    get scrollTop() { return position; },
    set scrollTop(next: number) { position = Math.min(next, this.scrollHeight - this.clientHeight); },
  };
  (tree.props?.ref as { current: unknown }).current = element;
  const scroll = (top: number) => {
    element.scrollTop = top;
    (tree.props?.onScroll as (e: unknown) => void)({ currentTarget: element });
  };
  scroll(2005);
  lines = [...lines.slice(2), { seq: 10_001, message: 'final\ncontinuation' }];
  tree = render();
  expect(element.scrollTop).toBe(1965);
  expect(visible(render()).some(row => textOf(row) === 'log-101')).toBe(true);

  scroll(element.scrollHeight - element.clientHeight - 35);
  element.scrollHeight += 20;
  lines = [...lines, { seq: 10_002, message: 'newest' }];
  render();
  expect(element.scrollTop).toBe(element.scrollHeight - element.clientHeight);
  expect(textOf(visible(render()).at(-1))).toBe('newest');
});
