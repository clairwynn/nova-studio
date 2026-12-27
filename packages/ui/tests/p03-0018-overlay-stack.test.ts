import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

interface VNode {
  type: unknown;
  props?: Record<string, unknown>;
}

interface RefObject {
  current: unknown;
}

interface ListenerEntry {
  fn: (e: MockEvent) => void;
  capture: boolean;
}

interface MockEvent {
  key?: string;
  keyCode?: number;
  isComposing?: boolean;
  repeat?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  immediateStopped: boolean;
  target?: unknown;
  currentTarget?: unknown;
  relatedTarget?: unknown;
  preventDefault: () => void;
  stopPropagation: () => void;
  stopImmediatePropagation: () => void;
}

interface EventBus {
  addEventListener: (type: string, fn: (e: MockEvent) => void, opts?: boolean | { capture?: boolean }) => void;
  removeEventListener: (type: string, fn: (e: MockEvent) => void, opts?: boolean | { capture?: boolean }) => void;
  dispatch: (type: string, event: MockEvent) => MockEvent;
}

interface MockDocument extends EventBus {
  activeElement: MockElement | null;
  documentElement: { clientWidth: number; clientHeight: number };
}

interface MockElementOptions {
  label?: string;
  disabled?: boolean;
  hidden?: boolean;
  isContentEditable?: boolean;
  tabIndex?: number;
  attrs?: Record<string, string>;
}

interface MockElement {
  label: string;
  tagName: string;
  disabled: boolean;
  isContentEditable: boolean;
  tabIndex: number;
  isConnected: boolean;
  offsetParent: Record<string, never> | null;
  ownerDocument: MockDocument;
  parentNode: MockElement | null;
  children: MockElement[];
  focusCount: number;
  append: (...nodes: MockElement[]) => void;
  focus: () => void;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  getClientRects: () => { left: number; top: number; width: number; height: number }[];
  contains: (target: unknown) => boolean;
  matches: (selector: string) => boolean;
  closest: (selector: string) => MockElement | null;
  querySelectorAll: (selector: string) => MockElement[];
}

type ComponentFn = (props: Record<string, unknown>) => unknown;

interface ComponentsModule {
  Modal: ComponentFn;
  InspectorDrawer: ComponentFn;
  useOverlayLayer?: unknown;
  hasLockedOverlay?: () => boolean;
}

interface InfoTooltipModule {
  InfoTooltip: ComponentFn;
}

interface HookSlot {
  states: unknown[];
  memos: { deps: unknown[] | undefined; value: unknown }[];
  effectDeps: (unknown[] | undefined)[];
  cleanups: ((() => void) | undefined)[];
  si: number;
  mi: number;
  ei: number;
  idSeq: number;
  pending: (() => void)[];
}

const isVNode = (v: unknown): v is VNode => typeof v === 'object' && v !== null && 'type' in v;
const isRefObject = (v: unknown): v is RefObject => typeof v === 'object' && v !== null && 'current' in v;

const parseCapture = (opts?: boolean | { capture?: boolean }): boolean =>
  typeof opts === 'boolean' ? opts : Boolean(opts?.capture);

function makeEvent(init: Partial<MockEvent> = {}): MockEvent {
  const evt: MockEvent = {
    defaultPrevented: false,
    propagationStopped: false,
    immediateStopped: false,
    preventDefault() {
      evt.defaultPrevented = true;
    },
    stopPropagation() {
      evt.propagationStopped = true;
    },
    stopImmediatePropagation() {
      evt.propagationStopped = true;
      evt.immediateStopped = true;
    },
    ...init,
  };
  return evt;
}

function createEventBus(): EventBus {
  const map = new Map<string, ListenerEntry[]>();
  return {
    addEventListener(type, fn, opts) {
      const capture = parseCapture(opts);
      const list = map.get(type) ?? [];
      if (list.some((e) => e.fn === fn && e.capture === capture)) return;
      map.set(type, [...list, { fn, capture }]);
    },
    removeEventListener(type, fn, opts) {
      const capture = parseCapture(opts);
      const list = map.get(type);
      if (list) map.set(type, list.filter((e) => !(e.fn === fn && e.capture === capture)));
    },
    dispatch(type, event) {
      const list = [...(map.get(type) ?? [])];
      for (const phase of [true, false] as const) {
        for (const entry of list) {
          if (entry.capture === phase) {
            entry.fn(event);
            if (event.immediateStopped) return event;
          }
        }
        if (event.propagationStopped) return event;
      }
      return event;
    },
  };
}

function matchSingleAttr(el: MockElement, raw: string): boolean {
  const m = /^([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?$/.exec(raw.trim());
  if (!m) return false;
  const name = m[1]!.toLowerCase();
  const expected = m[2] ?? m[3] ?? m[4];
  if (expected === undefined) return el.hasAttribute(name);
  return el.getAttribute(name) === expected;
}

function matchCompound(el: MockElement, selector: string): boolean {
  let rest = selector.trim();
  if (!rest) return false;
  const notClauses: string[] = [];
  rest = rest.replace(/:not\(([^)]+)\)/g, (_all, inner: string) => {
    notClauses.push(inner.trim());
    return '';
  });
  for (const neg of notClauses) {
    if (matchCompound(el, neg)) return false;
  }
  const attrClauses: string[] = [];
  rest = rest.replace(/\[([^\]]+)\]/g, (_all, inner: string) => {
    attrClauses.push(inner);
    return '';
  });
  for (const attr of attrClauses) {
    if (!matchSingleAttr(el, attr)) return false;
  }
  const tag = rest.trim().toLowerCase();
  if (tag && tag !== '*' && el.tagName.toLowerCase() !== tag) return false;
  return true;
}

function matchesSelector(el: MockElement, selector: string): boolean {
  return selector.split(',').some((part) => matchCompound(el, part));
}

function createMockElement(doc: MockDocument, tag: string, opts: MockElementOptions = {}): MockElement {
  const tagName = tag.toUpperCase();
  const interactive = ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A'].includes(tagName);
  const attrs = new Map<string, string>();
  if (opts.attrs) {
    for (const [k, v] of Object.entries(opts.attrs)) attrs.set(k.toLowerCase(), v);
  }
  if (opts.disabled) attrs.set('disabled', '');
  if (opts.isContentEditable) attrs.set('contenteditable', 'true');
  if (tagName === 'A' && !attrs.has('href')) attrs.set('href', '#');
  if (opts.tabIndex !== undefined) attrs.set('tabindex', String(opts.tabIndex));

  const el: MockElement = {
    label: opts.label ?? tagName.toLowerCase(),
    tagName,
    disabled: Boolean(opts.disabled),
    isContentEditable: Boolean(opts.isContentEditable),
    tabIndex: opts.tabIndex ?? (interactive ? 0 : -1),
    isConnected: true,
    offsetParent: opts.hidden ? null : {},
    ownerDocument: doc,
    parentNode: null,
    children: [],
    focusCount: 0,
    append(...nodes) {
      for (const node of nodes) {
        node.parentNode = el;
        el.children.push(node);
      }
    },
    focus() {
      if (el.disabled) return;
      el.focusCount += 1;
      doc.activeElement = el;
    },
    getAttribute(name) {
      const key = name.toLowerCase();
      if (key === 'disabled') return el.disabled ? '' : attrs.get(key) ?? null;
      if (key === 'tabindex') return attrs.get(key) ?? (interactive ? null : null);
      return attrs.get(key) ?? null;
    },
    hasAttribute(name) {
      const key = name.toLowerCase();
      if (key === 'disabled') return el.disabled || attrs.has(key);
      return attrs.has(key);
    },
    setAttribute(name, value) {
      const key = name.toLowerCase();
      attrs.set(key, value);
      if (key === 'disabled') el.disabled = true;
      if (key === 'tabindex') el.tabIndex = Number(value);
      if (key === 'contenteditable') el.isContentEditable = value !== 'false';
    },
    removeAttribute(name) {
      const key = name.toLowerCase();
      attrs.delete(key);
      if (key === 'disabled') el.disabled = false;
      if (key === 'contenteditable') el.isContentEditable = false;
    },
    getClientRects() {
      return opts.hidden ? [] : [{ left: 0, top: 0, width: 100, height: 32 }];
    },
    contains(target) {
      if (target === el) return true;
      return el.children.some((child) => child.contains(target));
    },
    matches(selector) {
      return matchesSelector(el, selector);
    },
    closest(selector) {
      let cur: MockElement | null = el;
      while (cur) {
        if (matchesSelector(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelectorAll(selector) {
      const out: MockElement[] = [];
      const walk = (node: MockElement): void => {
        for (const child of node.children) {
          if (matchesSelector(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(el);
      return out;
    },
  };
  return el;
}

function findNodes(root: unknown, pred: (node: VNode) => boolean): VNode[] {
  const out: VNode[] = [];
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) {
      n.forEach(walk);
      return;
    }
    if (!isVNode(n)) return;
    if (pred(n)) out.push(n);
    walk(n.props?.children);
  };
  walk(root);
  return out;
}

function createModuleHost() {
  let activeSlot: HookSlot | null = null;
  const needSlot = (): HookSlot => {
    if (!activeSlot) throw new Error('hook called outside component render');
    return activeSlot;
  };
  const changed = (a: unknown[] | undefined, b: unknown[] | undefined): boolean =>
    a === undefined || b === undefined || a.length !== b.length || b.some((v, i) => !Object.is(v, a[i]));

  const react = {
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const s = needSlot();
      const k = s.si++;
      if (!(k in s.states)) s.states[k] = typeof init === 'function' ? (init as () => T)() : init;
      return [
        s.states[k] as T,
        (next) => {
          s.states[k] = typeof next === 'function' ? (next as (prev: T) => T)(s.states[k] as T) : next;
        },
      ];
    },
    useRef<T>(init: T): { current: T } {
      return react.useState({ current: init })[0];
    },
    useId(): string {
      const s = needSlot();
      return react.useState(() => `:r${s.idSeq++}:`)[0];
    },
    useMemo<T>(factory: () => T, deps?: unknown[]): T {
      const s = needSlot();
      const k = s.mi++;
      if (!s.memos[k] || changed(s.memos[k]?.deps, deps)) s.memos[k] = { deps, value: factory() };
      return s.memos[k]!.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      return react.useMemo(() => fn, deps);
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]): void {
      const s = needSlot();
      const k = s.ei++;
      if (changed(s.effectDeps[k], deps)) {
        s.effectDeps[k] = deps;
        s.pending.push(() => {
          s.cleanups[k]?.();
          const c = fn();
          s.cleanups[k] = typeof c === 'function' ? c : undefined;
        });
      }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]): void {
      react.useEffect(fn, deps);
    },
  };

  const jsx = (type: unknown, props?: Record<string, unknown>): VNode => ({ type, props });
  const cache = new Map<string, Record<string, unknown>>();

  const resolveLocal = (fromFile: string, specifier: string): string => {
    const base = path.resolve(path.dirname(path.join(SRC_DIR, fromFile)), specifier);
    const stem = base.replace(/\.(?:js|mjs|cjs)$/, '');
    for (const candidate of [base, `${stem}.tsx`, `${stem}.ts`]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return path.relative(SRC_DIR, candidate).replace(/\\/g, '/');
      }
    }
    throw new Error(`unexpected local require: ${specifier} from ${fromFile}`);
  };

  const load = <T extends object>(file: string): T => {
    const norm = file.replace(/\\/g, '/');
    if (cache.has(norm)) return cache.get(norm)! as T;
    const code = ts.transpileModule(fs.readFileSync(path.join(SRC_DIR, norm), 'utf8'), {
      fileName: norm,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;
    const mod: Record<string, unknown> = {};
    cache.set(norm, mod);
    const req = (id: string): unknown => {
      if (id === 'react') return { __esModule: true, default: react, ...react };
      if (id === 'react-dom') return { createPortal: (node: unknown) => node };
      if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
      if (id === 'lucide-react') return { X: 'X', FolderOpen: 'FolderOpen' };
      if (id.startsWith('./') || id.startsWith('../')) return load(resolveLocal(norm, id));
      throw new Error(`unexpected require: ${id}`);
    };
    const fn = new Function('exports', 'require', code) as (
      e: Record<string, unknown>,
      r: (id: string) => unknown,
    ) => void;
    fn(mod, req);
    return mod as T;
  };

  const createInstance = (onCommit?: (tree: unknown) => void) => {
    const slot: HookSlot = {
      states: [],
      memos: [],
      effectDeps: [],
      cleanups: [],
      si: 0,
      mi: 0,
      ei: 0,
      idSeq: 0,
      pending: [],
    };
    const render = (fn: () => unknown): unknown => {
      slot.si = 0;
      slot.mi = 0;
      slot.ei = 0;
      slot.pending = [];
      const prev = activeSlot;
      activeSlot = slot;
      let tree: unknown;
      try {
        tree = fn();
      } finally {
        activeSlot = prev;
      }
      onCommit?.(tree);
      for (const run of slot.pending) run();
      return tree;
    };
    const unmount = (): void => {
      onCommit?.(null);
      for (let i = 0; i < slot.cleanups.length; i += 1) {
        slot.cleanups[i]?.();
        slot.cleanups[i] = undefined;
      }
    };
    return { render, unmount };
  };

  return { load, createInstance };
}

function attachRefValue(ref: unknown, value: unknown): void {
  if (isRefObject(ref)) ref.current = value;
  else if (typeof ref === 'function') (ref as (v: unknown) => void)(value);
}

function createOverlayHarness(
  host: ReturnType<typeof createModuleHost>,
  doc: MockDocument,
  renderOverlay: () => unknown,
  label: string,
) {
  const container = createMockElement(doc, 'div', { label: `${label}:container`, tabIndex: -1 });
  const backdrop = createMockElement(doc, 'div', { label: `${label}:backdrop`, tabIndex: -1 });
  backdrop.append(container);
  let lastRefs: unknown[] = [];

  const bindTree = (tree: unknown): void => {
    for (const ref of lastRefs) attachRefValue(ref, null);
    lastRefs = [];
    if (!isVNode(tree)) return;
    const dialogNode = findNodes(tree, (n) => n.props?.role === 'dialog')[0];
    if (!dialogNode) return;
    const hostRefs = findNodes(
      dialogNode,
      (n) => (n.type === 'div' || n.type === 'aside') && (isRefObject(n.props?.ref) || typeof n.props?.ref === 'function'),
    );
    if (hostRefs.length === 1) {
      attachRefValue(hostRefs[0]!.props?.ref, container);
      lastRefs.push(hostRefs[0]!.props?.ref);
    } else if (hostRefs.length >= 2) {
      attachRefValue(hostRefs[0]!.props?.ref, backdrop);
      lastRefs.push(hostRefs[0]!.props?.ref);
      for (const node of hostRefs.slice(1)) {
        attachRefValue(node.props?.ref, container);
        lastRefs.push(node.props?.ref);
      }
    }
  };

  const inst = host.createInstance(bindTree);
  return {
    container,
    backdrop,
    render: () => inst.render(renderOverlay) as VNode | null,
    unmount: () => inst.unmount(),
  };
}

function populateFocusables(doc: MockDocument, container: MockElement, prefix: string) {
  const first = createMockElement(doc, 'button', { label: `${prefix}:first`, attrs: { type: 'button' } });
  const input = createMockElement(doc, 'input', { label: `${prefix}:input`, attrs: { type: 'text' } });
  const disabled = createMockElement(doc, 'button', { label: `${prefix}:disabled`, disabled: true });
  const last = createMockElement(doc, 'button', { label: `${prefix}:last`, attrs: { type: 'button' } });
  container.append(first, input, disabled, last);
  return { first, input, disabled, last };
}

function withMockDom<T>(fn: (win: EventBus, doc: MockDocument) => T): T {
  const win = createEventBus();
  const doc: MockDocument = Object.assign(createEventBus(), {
    activeElement: null as MockElement | null,
    documentElement: { clientWidth: 1280, clientHeight: 800 },
  });
  const g = globalThis as Record<string, unknown>;
  const prevWin = g.window;
  const prevDoc = g.document;
  g.window = Object.assign(win, { innerWidth: 1280, innerHeight: 800 });
  g.document = doc;
  try {
    return fn(win, doc);
  } finally {
    if (prevWin === undefined) delete g.window;
    else g.window = prevWin;
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
  }
}

describe('Defect 4: stacked overlay keyboard ownership, locked block, focus trap & restoration', () => {
  it('1. stacked unlocked Modals: Escape and Enter belong exclusively to top Modal', () => {
    withMockDom((win, doc) => {
      const host = createModuleHost();
      const ui = host.load<ComponentsModule>('components.tsx');
      let [belowCloses, belowConfirms, topCloses, topConfirms] = [0, 0, 0, 0];
      let [belowOpen, topOpen] = [true, true];
      let topHasConfirm = true;

      const below = createOverlayHarness(host, doc, () =>
        ui.Modal({
          open: belowOpen,
          title: '下层弹窗',
          onClose: () => { belowCloses += 1; },
          onConfirm: () => { belowConfirms += 1; },
          children: 'below',
        }), 'below');
      const top = createOverlayHarness(host, doc, () =>
        ui.Modal({
          open: topOpen,
          title: '上层弹窗',
          onClose: () => { topCloses += 1; },
          onConfirm: topHasConfirm ? () => { topConfirms += 1; } : undefined,
          children: 'top',
        }), 'top');

      try {
        below.render();
        top.render();
        const topEls = populateFocusables(doc, top.container, 'top');
        topEls.input.focus();

        win.dispatch('keydown', makeEvent({ key: 'Enter', target: topEls.input }));
        expect([topConfirms, belowConfirms]).toEqual([1, 0]);

        win.dispatch('keydown', makeEvent({ key: 'Escape', target: topEls.input }));
        expect([topCloses, belowCloses]).toEqual([1, 0]);

        topHasConfirm = false;
        top.render();
        win.dispatch('keydown', makeEvent({ key: 'Enter', target: topEls.input }));
        expect([topConfirms, belowConfirms]).toEqual([1, 0]);

        topOpen = false;
        top.render();
        win.dispatch('keydown', makeEvent({ key: 'Enter', target: below.container }));
        win.dispatch('keydown', makeEvent({ key: 'Escape', target: below.container }));
        expect([belowConfirms, belowCloses]).toEqual([1, 1]);

        belowOpen = false;
        below.render();
        expect(typeof ui.useOverlayLayer).toBe('function');
        expect(typeof ui.hasLockedOverlay).toBe('function');
      } finally {
        top.unmount();
        below.unmount();
      }
    });
  });

  it('2. stacked Modal with locked top Modal (closeDisabled=true): blocks Escape/Enter and sets hasLockedOverlay', () => {
    withMockDom((win, doc) => {
      const host = createModuleHost();
      const ui = host.load<ComponentsModule>('components.tsx');
      let [belowCloses, belowConfirms, topCloses, topConfirms] = [0, 0, 0, 0];
      let [topOpen, topLocked] = [true, true];

      const below = createOverlayHarness(host, doc, () =>
        ui.Modal({
          open: true,
          title: '下层危险确认',
          onClose: () => { belowCloses += 1; },
          onConfirm: () => { belowConfirms += 1; },
          children: 'below',
        }), 'below');
      const top = createOverlayHarness(host, doc, () =>
        ui.Modal({
          open: topOpen,
          title: '执行中锁定弹窗',
          closeDisabled: topLocked,
          onClose: () => { topCloses += 1; },
          onConfirm: () => { topConfirms += 1; },
          children: 'busy',
        }), 'top');

      try {
        below.render();
        const topTree = top.render();
        const topEls = populateFocusables(doc, top.container, 'top-locked');
        topEls.input.focus();

        (topTree?.props?.onMouseDown as (e: MockEvent) => void)(makeEvent({ target: 'bg', currentTarget: 'bg' }));
        win.dispatch('keydown', makeEvent({ key: 'Escape', target: topEls.input }));
        win.dispatch('keydown', makeEvent({ key: 'Enter', target: topEls.input }));
        expect([topCloses, topConfirms, belowCloses, belowConfirms]).toEqual([0, 0, 0, 0]);
        expect(typeof ui.hasLockedOverlay).toBe('function');
        expect(ui.hasLockedOverlay?.()).toBe(true);

        topLocked = false;
        top.render();
        expect(ui.hasLockedOverlay?.()).toBe(false);

        topLocked = true;
        top.render();
        expect(ui.hasLockedOverlay?.()).toBe(true);

        topOpen = false;
        top.render();
        expect(ui.hasLockedOverlay?.()).toBe(false);

        win.dispatch('keydown', makeEvent({ key: 'Escape', target: below.container }));
        win.dispatch('keydown', makeEvent({ key: 'Enter', target: below.container }));
        expect([belowCloses, belowConfirms]).toEqual([1, 1]);

        topOpen = true;
        topLocked = true;
        top.render();
        expect(ui.hasLockedOverlay?.()).toBe(true);
        top.unmount();
        expect(ui.hasLockedOverlay?.()).toBe(false);
      } finally {
        top.unmount();
        below.unmount();
      }
    });
  });

  it('3. stacked InspectorDrawer and Modal in both orders (locked and unlocked): zero keyboard leak', () => {
    withMockDom((win, doc) => {
      const host = createModuleHost();
      const ui = host.load<ComponentsModule>('components.tsx');

      // Direction A: InspectorDrawer below, Modal above (unlocked then locked)
      let [drawerCloses, modalCloses, modalConfirms] = [0, 0, 0];
      let [modalOpen, modalLocked] = [true, false];
      const drawerA = createOverlayHarness(host, doc, () =>
        ui.InspectorDrawer({
          open: true,
          title: '下层检查器',
          onClose: () => { drawerCloses += 1; },
          children: 'drawer',
        }), 'drawerA');
      const modalA = createOverlayHarness(host, doc, () =>
        ui.Modal({
          open: modalOpen,
          title: '上层弹窗',
          closeDisabled: modalLocked,
          onClose: () => { modalCloses += 1; },
          onConfirm: () => { modalConfirms += 1; },
          children: 'modal',
        }), 'modalA');

      try {
        drawerA.render();
        modalA.render();
        const modalEls = populateFocusables(doc, modalA.container, 'modalA');
        modalEls.input.focus();

        win.dispatch('keydown', makeEvent({ key: 'Enter', target: modalEls.input }));
        win.dispatch('keydown', makeEvent({ key: 'Escape', target: modalEls.input }));
        expect([modalConfirms, modalCloses, drawerCloses]).toEqual([1, 1, 0]);

        modalLocked = true;
        modalA.render();
        win.dispatch('keydown', makeEvent({ key: 'Escape', target: modalEls.input }));
        win.dispatch('keydown', makeEvent({ key: 'Enter', target: modalEls.input }));
        expect([modalConfirms, modalCloses, drawerCloses]).toEqual([1, 1, 0]);
        expect(ui.hasLockedOverlay?.()).toBe(true);

        modalOpen = false;
        modalA.render();
        expect(ui.hasLockedOverlay?.()).toBe(false);
        win.dispatch('keydown', makeEvent({ key: 'Escape', target: drawerA.container }));
        expect(drawerCloses).toBe(1);
      } finally {
        modalA.unmount();
        drawerA.unmount();
      }

      // Direction B: Modal below (with onConfirm/onClose), InspectorDrawer above
      let [bModalCloses, bModalConfirms, bDrawerCloses] = [0, 0, 0];
      let bDrawerOpen = true;
      const modalB = createOverlayHarness(host, doc, () =>
        ui.Modal({
          open: true,
          title: '下层弹窗',
          onClose: () => { bModalCloses += 1; },
          onConfirm: () => { bModalConfirms += 1; },
          children: 'modal',
        }), 'modalB');
      const drawerB = createOverlayHarness(host, doc, () =>
        ui.InspectorDrawer({
          open: bDrawerOpen,
          title: '上层检查器',
          onClose: () => { bDrawerCloses += 1; },
          children: 'drawer',
        }), 'drawerB');

      try {
        modalB.render();
        drawerB.render();
        const drawerEls = populateFocusables(doc, drawerB.container, 'drawerB');
        drawerEls.input.focus();

        win.dispatch('keydown', makeEvent({ key: 'Enter', target: drawerEls.input }));
        expect([bModalConfirms, bModalCloses, bDrawerCloses]).toEqual([0, 0, 0]);

        win.dispatch('keydown', makeEvent({ key: 'Escape', target: drawerEls.input }));
        expect([bDrawerCloses, bModalCloses, bModalConfirms]).toEqual([1, 0, 0]);

        bDrawerOpen = false;
        drawerB.render();
        win.dispatch('keydown', makeEvent({ key: 'Enter', target: modalB.container }));
        win.dispatch('keydown', makeEvent({ key: 'Escape', target: modalB.container }));
        expect([bModalConfirms, bModalCloses]).toEqual([1, 1]);
      } finally {
        drawerB.unmount();
        modalB.unmount();
      }
    });
  });

  it('4. Tab and Shift+Tab trap focus inside topmost overlay container without escaping to lower layer', () => {
    withMockDom((win, doc) => {
      const host = createModuleHost();
      const ui = host.load<ComponentsModule>('components.tsx');
      const backgroundBtn = createMockElement(doc, 'button', { label: 'background' });

      const lower = createOverlayHarness(host, doc, () =>
        ui.Modal({ open: true, title: '下层', onClose: () => {}, children: 'lower' }), 'lower');
      const upper = createOverlayHarness(host, doc, () =>
        ui.Modal({ open: true, title: '上层', onClose: () => {}, children: 'upper' }), 'upper');

      const lowerEls = populateFocusables(doc, lower.container, 'lower');
      const upperEls = populateFocusables(doc, upper.container, 'upper');

      try {
        lower.render();
        upper.render();
        lowerEls.first.focusCount = 0;
        lowerEls.last.focusCount = 0;

        // Forward wrap from last -> first
        upperEls.last.focus();
        const fwdWrap = win.dispatch('keydown', makeEvent({ key: 'Tab', target: upperEls.last }));
        expect([fwdWrap.defaultPrevented, doc.activeElement]).toEqual([true, upperEls.first]);

        // Backward wrap from first -> last
        upperEls.first.focus();
        const bwdWrap = win.dispatch('keydown', makeEvent({ key: 'Tab', shiftKey: true, target: upperEls.first }));
        expect([bwdWrap.defaultPrevented, doc.activeElement]).toEqual([true, upperEls.last]);

        // Pull stray focus from background and lower overlay back inside top container
        backgroundBtn.focus();
        backgroundBtn.focusCount = 0;
        const pullBg = win.dispatch('keydown', makeEvent({ key: 'Tab', target: backgroundBtn }));
        expect(pullBg.defaultPrevented).toBe(true);
        expect(upper.container.contains(doc.activeElement)).toBe(true);

        lowerEls.first.focus();
        lowerEls.first.focusCount = 0;
        const pullLower = win.dispatch('keydown', makeEvent({ key: 'Tab', shiftKey: true, target: lowerEls.first }));
        expect(pullLower.defaultPrevented).toBe(true);
        expect(upper.container.contains(doc.activeElement)).toBe(true);

        // Middle Tab must not escape top container; IME Tab is ignored
        upperEls.first.focus();
        win.dispatch('keydown', makeEvent({ key: 'Tab', target: upperEls.first }));
        expect(upper.container.contains(doc.activeElement)).toBe(true);

        const imeTab = win.dispatch('keydown', makeEvent({ key: 'Tab', isComposing: true, target: upperEls.last }));
        expect(imeTab.defaultPrevented).toBe(false);
        expect([backgroundBtn.focusCount, lowerEls.first.focusCount, lowerEls.last.focusCount]).toEqual([0, 0, 0]);
      } finally {
        upper.unmount();
        lower.unmount();
      }
    });
  });

  it('5. focus restoration on close and continuous open/close cycles across Modal and InspectorDrawer', () => {
    withMockDom((win, doc) => {
      const host = createModuleHost();
      const ui = host.load<ComponentsModule>('components.tsx');
      const triggerBtn = createMockElement(doc, 'button', { label: 'trigger' });

      let [lowerOpen, upperOpen, upperIsDrawer] = [false, false, false];
      const lower = createOverlayHarness(host, doc, () =>
        ui.Modal({ open: lowerOpen, title: '下层弹窗', onClose: () => {}, children: 'lower' }), 'lower');
      const upper = createOverlayHarness(host, doc, () =>
        upperIsDrawer
          ? ui.InspectorDrawer({ open: upperOpen, title: '上层抽屉', onClose: () => {}, children: 'drawer' })
          : ui.Modal({ open: upperOpen, title: '上层弹窗', onClose: () => {}, children: 'upper' }), 'upper');

      const lowerEls = populateFocusables(doc, lower.container, 'lower');
      const upperEls = populateFocusables(doc, upper.container, 'upper');

      try {
        for (const [cycle, asDrawer] of [[0, false], [1, true], [2, false]] as const) {
          upperIsDrawer = asDrawer;
          triggerBtn.focus();
          expect(doc.activeElement, `cycle ${cycle} trigger`).toBe(triggerBtn);

          lowerOpen = true;
          lower.render();
          lowerEls.first.focus();

          upperOpen = true;
          upper.render();
          upperEls.input.focus();

          upperOpen = false;
          upper.render();
          expect(doc.activeElement, `cycle ${cycle} restore lower`).toBe(lowerEls.first);

          lowerOpen = false;
          lower.render();
          expect(doc.activeElement, `cycle ${cycle} restore trigger`).toBe(triggerBtn);
        }

        // Direct unmount restoration
        triggerBtn.focus();
        lowerOpen = true;
        lower.render();
        lowerEls.first.focus();
        upperOpen = true;
        upper.render();
        upperEls.input.focus();
        upper.unmount();
        expect(doc.activeElement).toBe(lowerEls.first);
        lower.unmount();
        expect(doc.activeElement).toBe(triggerBtn);
        void win;
      } finally {
        upper.unmount();
        lower.unmount();
      }
    });
  });

  it('6. InfoTooltip capture Escape and IME composition guards above stacked Modals', () => {
    withMockDom((win, doc) => {
      const host = createModuleHost();
      const ui = host.load<ComponentsModule>('components.tsx');
      const { InfoTooltip } = host.load<InfoTooltipModule>('InfoTooltip.tsx');
      let [belowCloses, belowConfirms, topCloses, topConfirms] = [0, 0, 0, 0];
      let topOpen = true;

      const below = createOverlayHarness(host, doc, () =>
        ui.Modal({
          open: true,
          title: '下层弹窗',
          onClose: () => { belowCloses += 1; },
          onConfirm: () => { belowConfirms += 1; },
          children: 'below',
        }), 'below');
      const top = createOverlayHarness(host, doc, () =>
        ui.Modal({
          open: topOpen,
          title: '上层弹窗',
          onClose: () => { topCloses += 1; },
          onConfirm: () => { topConfirms += 1; },
          children: 'top',
        }), 'top');
      const tipRoot = createMockElement(doc, 'span', { label: 'tooltip-root' });
      const tipInst = host.createInstance();
      const renderTip = () => tipInst.render(() => InfoTooltip({ content: '参数说明正文', label: '说明' })) as VNode;

      try {
        below.render();
        top.render();
        const topEls = populateFocusables(doc, top.container, 'top');
        top.container.append(tipRoot);
        topEls.input.focus();

        let tip = renderTip();
        (tip.props?.ref as RefObject).current = tipRoot;
        (tip.props?.onFocus as () => void)();
        tip = renderTip();
        (tip.props?.ref as RefObject).current = tipRoot;
        expect(findNodes(tip, (n) => n.props?.role === 'tooltip')).toHaveLength(1);

        // IME events must be ignored by tooltip and both modals
        win.dispatch('keydown', makeEvent({ key: 'Escape', isComposing: true, target: topEls.input }));
        win.dispatch('keydown', makeEvent({ key: 'Escape', keyCode: 229, target: topEls.input }));
        win.dispatch('keydown', makeEvent({ key: 'Enter', isComposing: true, target: topEls.input }));
        win.dispatch('keydown', makeEvent({ key: 'Enter', keyCode: 229, target: topEls.input }));
        expect(findNodes(renderTip(), (n) => n.props?.role === 'tooltip')).toHaveLength(1);
        expect([topCloses, belowCloses, topConfirms, belowConfirms]).toEqual([0, 0, 0, 0]);

        // 1st Escape closes tooltip only
        const esc1 = win.dispatch('keydown', makeEvent({ key: 'Escape', target: topEls.input }));
        expect([esc1.defaultPrevented, esc1.immediateStopped, topCloses, belowCloses]).toEqual([true, true, 0, 0]);
        expect(findNodes(renderTip(), (n) => n.props?.role === 'tooltip')).toHaveLength(0);

        // 2nd Escape closes top Modal only
        win.dispatch('keydown', makeEvent({ key: 'Escape', target: topEls.input }));
        expect([topCloses, belowCloses]).toEqual([1, 0]);
        topOpen = false;
        top.render();

        // 3rd Escape closes lower Modal
        win.dispatch('keydown', makeEvent({ key: 'Escape', target: below.container }));
        expect(belowCloses).toBe(1);
      } finally {
        tipInst.unmount();
        top.unmount();
        below.unmount();
      }
    });
  });
});
