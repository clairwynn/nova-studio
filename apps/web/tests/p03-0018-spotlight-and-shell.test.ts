import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import type { ComputeSession } from '@stelaxis/plugin-sdk';
import { createQuitGuardController } from '../src/components/quitGuardCheck.js';
import { getQuitSessionProtection, recheckQuitStopTargets } from '../src/components/quitGuardSessions.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC = path.resolve(HERE, '../src');
const UI_SRC = path.resolve(HERE, '../../../packages/ui/src');
const SPOT_PATH = path.join(WEB_SRC, 'components/SpotlightModal.tsx');
const SHELL_PATH = path.join(WEB_SRC, 'components/AppShell.tsx');
const QUIT_PATH = path.join(WEB_SRC, 'components/QuitGuardModal.tsx');
const DISCOVERY_PATH = path.join(WEB_SRC, 'lib/hostDiscovery.ts');
const UI_CMP_PATH = path.join(UI_SRC, 'components.tsx');

interface VNode {
  type: unknown;
  props?: Record<string, unknown>;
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
interface MockElement {
  tagName: string;
  role?: string;
  tabIndex: number;
  disabled: boolean;
  hidden: boolean;
  isConnected: boolean;
  isContentEditable?: boolean;
  offsetParent: Record<string, never>;
  style: Record<string, string>;
  type: string;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  children: MockElement[];
  parentElement: MockElement | null;
  focusCalls: number;
  onFocusHandler?: (event: { relatedTarget: MockElement | null }) => void;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  contains: (node: unknown) => boolean;
  closest: (selector: string) => MockElement | null;
  querySelectorAll: (selector: string) => MockElement[];
  querySelector: (selector: string) => MockElement | null;
  matches: (selector: string) => boolean;
  focus: () => void;
  getBoundingClientRect: () => { width: number; height: number; top: number; left: number; right: number; bottom: number };
  getClientRects: () => { length: number };
  scrollIntoView: () => void;
}
interface MockDoc extends ReturnType<typeof createEventBus> {
  activeElement: MockElement | null;
  body: MockElement;
  documentElement: { clientWidth: number; clientHeight: number; classList: { add: () => void; remove: () => void } };
}
interface MockWin extends ReturnType<typeof createEventBus> {
  innerWidth: number;
  innerHeight: number;
  matchMedia: () => { matches: boolean; addEventListener: () => void; removeEventListener: () => void };
  requestAnimationFrame: (cb: (t: number) => void) => number;
  cancelAnimationFrame: (id: number) => void;
}
interface InstanceState {
  states: unknown[];
  memos: { deps: unknown[] | undefined; value: unknown }[];
  effectDeps: (unknown[] | undefined)[];
  cleanups: ((() => void) | undefined)[];
  si: number;
  mi: number;
  ei: number;
}
interface EffectTask {
  run: () => void;
}
interface UiModuleExports {
  Modal: (props: Record<string, unknown>) => VNode | null;
  Button: (props: Record<string, unknown>) => VNode;
  Badge: (props: Record<string, unknown>) => VNode;
  StatusDot: (props: Record<string, unknown>) => VNode;
  cn: (...classes: (string | false | null | undefined)[]) => string;
  useOverlayLayer?: (opts: Record<string, unknown>) => void;
  hasLockedOverlay?: () => boolean;
}
interface SpotlightExports {
  SpotlightModal: (props: Record<string, unknown>) => VNode | null;
}
interface AppShellExports {
  AppShell: (props: Record<string, unknown>) => VNode;
}
interface QuitGuardExports {
  QuitGuardModal: (props: Record<string, unknown>) => VNode | null;
}
interface SessionsReply {
  complete?: boolean; sessions: ComputeSession[];
  errors: { providerId: string; error: string }[];
}

const isVNode = (v: unknown): v is VNode => typeof v === 'object' && v !== null && 'type' in v;
const textOf = (n: unknown): string =>
  typeof n === 'string' || typeof n === 'number'
    ? String(n)
    : Array.isArray(n)
      ? n.map(textOf).join('')
      : isVNode(n)
        ? textOf(n.props?.children)
        : '';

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

function normalizeCapture(opts: unknown): boolean {
  if (typeof opts === 'boolean') return opts;
  if (typeof opts === 'object' && opts !== null && 'capture' in opts) {
    return Boolean((opts as { capture?: unknown }).capture);
  }
  return false;
}

function createEventBus() {
  const map = new Map<string, ListenerEntry[]>();
  return {
    addEventListener(type: string, fn: (e: MockEvent) => void, opts?: unknown) {
      const capture = normalizeCapture(opts);
      map.set(type, [...(map.get(type) ?? []), { fn, capture }]);
    },
    removeEventListener(type: string, fn: (e: MockEvent) => void, opts?: unknown) {
      const capture = normalizeCapture(opts);
      const list = map.get(type);
      if (list) map.set(type, list.filter((entry) => !(entry.fn === fn && entry.capture === capture)));
    },
    dispatchPhase(type: string, event: MockEvent, capture: boolean) {
      const list = [...(map.get(type) ?? [])];
      for (const entry of list) {
        if (entry.capture === capture) {
          entry.fn(event);
          if (event.immediateStopped) return;
        }
      }
    },
  };
}

function dispatchKeyDown(win: MockWin, doc: MockDoc, init: Partial<MockEvent>): MockEvent {
  const event = makeEvent({ target: doc.activeElement, ...init });
  win.dispatchPhase('keydown', event, true);
  if (event.propagationStopped) return event;
  doc.dispatchPhase('keydown', event, true);
  if (event.propagationStopped) return event;
  doc.dispatchPhase('keydown', event, false);
  if (event.propagationStopped) return event;
  win.dispatchPhase('keydown', event, false);
  return event;
}

function toDatasetKey(attr: string): string {
  return attr.slice(5).replace(/-([a-z])/g, (_m, ch: string) => ch.toUpperCase());
}

function matchSimpleSelector(el: MockElement, raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.includes(':not(')) {
    const idx = trimmed.indexOf(':not(');
    const end = trimmed.lastIndexOf(')');
    if (idx >= 0 && end > idx) {
      const base = trimmed.slice(0, idx).trim();
      const inner = trimmed.slice(idx + 5, end).trim();
      if (base && !matchSimpleSelector(el, base)) return false;
      if (inner.startsWith('[disabled]')) return !el.disabled && !el.hasAttribute('disabled');
      if (matchSimpleSelector(el, inner)) return false;
      return true;
    }
  }
  const rest = trimmed.replace(/\[([^\]]+)\]/g, '').trim();
  if (rest) {
    const parts = rest.split(/(?=[.#])/).filter(Boolean);
    for (const part of parts) {
      if (part.startsWith('.')) {
        const cls = el.attrs.class ?? '';
        if (!cls.split(/\s+/).includes(part.slice(1))) return false;
      } else if (part.startsWith('#')) {
        if (el.attrs.id !== part.slice(1)) return false;
      } else if (part !== '*' && el.tagName.toLowerCase() !== part.toLowerCase()) {
        return false;
      }
    }
  }
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  let m: RegExpExecArray | null = attrRe.exec(trimmed);
  while (m !== null) {
    const name = m[1]!;
    const expected = m[2] ?? m[3] ?? m[4];
    if (expected === undefined) {
      if (!el.hasAttribute(name)) return false;
    } else if (el.getAttribute(name) !== expected) {
      return false;
    }
    m = attrRe.exec(trimmed);
  }
  return true;
}

function matchesSelector(el: MockElement, selector: string): boolean {
  return selector.split(',').some((part) => matchSimpleSelector(el, part));
}

function createMockElement(tag: string, doc: MockDoc, attrs: Record<string, string> = {}): MockElement {
  const dataset: Record<string, string> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('data-')) dataset[toDatasetKey(k)] = v;
  }
  const lower = tag.toLowerCase();
  const isNativeFocus = lower === 'button' || lower === 'input' || lower === 'select' || lower === 'textarea' || lower === 'a';
  const el: MockElement = {
    tagName: tag.toUpperCase(),
    role: attrs.role,
    tabIndex: attrs.tabindex !== undefined ? Number(attrs.tabindex) : isNativeFocus ? 0 : -1,
    disabled: 'disabled' in attrs,
    hidden: 'hidden' in attrs,
    isConnected: true,
    offsetParent: {},
    style: {},
    type: attrs.type ?? '',
    dataset,
    attrs: { ...attrs },
    children: [],
    parentElement: null,
    focusCalls: 0,
    getAttribute(name: string) {
      if (name === 'disabled') return el.disabled ? '' : null;
      return Object.hasOwn(el.attrs, name) ? el.attrs[name]! : null;
    },
    hasAttribute(name: string) {
      if (name === 'disabled') return el.disabled;
      return Object.hasOwn(el.attrs, name);
    },
    contains(node: unknown) {
      if (node === el) return true;
      return el.children.some((ch) => ch.contains(node));
    },
    closest(selector: string) {
      let cur: MockElement | null = el;
      while (cur) {
        if (matchesSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(selector: string) {
      const out: MockElement[] = [];
      const walk = (node: MockElement) => {
        for (const ch of node.children) {
          if (matchesSelector(ch, selector)) out.push(ch);
          walk(ch);
        }
      };
      walk(el);
      return out;
    },
    querySelector(selector: string) {
      return el.querySelectorAll(selector)[0] ?? null;
    },
    matches(selector: string) {
      return matchesSelector(el, selector);
    },
    focus() {
      el.focusCalls += 1;
      const relatedTarget = doc.activeElement;
      doc.activeElement = el;
      if (relatedTarget !== el) el.onFocusHandler?.({ relatedTarget });
    },
    getBoundingClientRect() {
      return { width: 120, height: 36, top: 0, left: 0, right: 120, bottom: 36 };
    },
    getClientRects() {
      return { length: 1 };
    },
    scrollIntoView() {},
  };
  return el;
}

function updateElementFromProps(el: MockElement, props: Record<string, unknown>): void {
  const attrs: Record<string, string> = {};
  const dataset: Record<string, string> = {};
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'children' || k === 'ref' || k === 'style' || k.startsWith('on')) continue;
    if (k === 'className') {
      attrs.class = String(v);
      continue;
    }
    if (k === 'tabIndex') {
      attrs.tabindex = String(v);
      continue;
    }
    const str = v === true ? (k === 'disabled' ? '' : 'true') : String(v);
    attrs[k] = str;
    if (k.startsWith('data-')) dataset[toDatasetKey(k)] = str;
  }
  el.attrs = attrs;
  el.dataset = dataset;
  el.role = attrs.role;
  el.disabled = Boolean(props.disabled);
  el.hidden = Boolean(props.hidden);
  el.type = attrs.type ?? '';
  const lower = el.tagName.toLowerCase();
  const isNativeFocus = lower === 'button' || lower === 'input' || lower === 'select' || lower === 'textarea' || lower === 'a';
  el.tabIndex = typeof props.tabIndex === 'number' ? props.tabIndex : isNativeFocus ? 0 : -1;
  el.onFocusHandler = typeof props.onFocus === 'function' ? (props.onFocus as MockElement['onFocusHandler']) : undefined;
}

function syncDomTree(root: unknown, doc: MockDoc, cache: Map<string, MockElement>): { elements: Map<string, MockElement> } {
  const elements = new Map<string, MockElement>();
  const attach = (node: unknown, key: string, parent: MockElement | null): void => {
    if (Array.isArray(node)) {
      node.forEach((child, i) => attach(child, `${key}.${i}`, parent));
      return;
    }
    if (!isVNode(node)) return;
    if (typeof node.type === 'string' && node.type !== 'Fragment') {
      const props = node.props ?? {};
      const elKey = `${key}:${node.type}:${String(props.id ?? props['data-spot-idx'] ?? props['aria-label'] ?? '')}`;
      let el = cache.get(elKey);
      if (!el) {
        el = createMockElement(node.type, doc);
        cache.set(elKey, el);
      }
      updateElementFromProps(el, props);
      el.children = [];
      el.parentElement = parent;
      if (parent) parent.children.push(el);
      elements.set(elKey, el);
      const refProp = props.ref;
      if (typeof refProp === 'function') {
        (refProp as (v: MockElement | null) => void)(el);
      } else if (typeof refProp === 'object' && refProp !== null && 'current' in refProp) {
        (refProp as { current: MockElement | null }).current = el;
      }
      attach(props.children, elKey, el);
      return;
    }
    attach(node.props?.children, `${key}.f`, parent);
  };
  attach(root, 'r', null);
  return { elements };
}

function withMockDom<T>(fn: (env: { win: MockWin; doc: MockDoc; flushRaf: () => void }) => T | Promise<T>): Promise<T> {
  const rafQueue: ((t: number) => void)[] = [];
  const winBus = createEventBus();
  const docBus = createEventBus();
  const doc: MockDoc = Object.assign(docBus, {
    activeElement: null as MockElement | null,
    body: null as unknown as MockElement,
    documentElement: { clientWidth: 1280, clientHeight: 800, classList: { add: () => {}, remove: () => {} } },
  });
  doc.body = createMockElement('body', doc);
  doc.activeElement = doc.body;
  const win: MockWin = Object.assign(winBus, {
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    requestAnimationFrame: (cb: (t: number) => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelAnimationFrame: () => {},
  });
  const g = globalThis as Record<string, unknown>;
  const prevWin = g.window;
  const prevDoc = g.document;
  g.window = win;
  g.document = doc;
  const flushRaf = () => {
    while (rafQueue.length > 0) {
      const cb = rafQueue.shift()!;
      cb(0);
    }
  };
  const restore = () => {
    if (prevWin === undefined) delete g.window;
    else g.window = prevWin;
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
  };
  return Promise.resolve()
    .then(() => fn({ win, doc, flushRaf }))
    .finally(restore);
}

function createSharedRuntime(options?: {
  onNavigate?: (path: string) => void;
  setThemeMode?: (mode: string) => void;
  getPathname?: () => string;
  overrideModule?: (id: string, fromFile: string) => unknown;
}) {
  const instances = new Map<string, InstanceState>();
  const moduleCache = new Map<string, Record<string, unknown>>();
  let current: InstanceState | null = null;
  let pendingEffects: EffectTask[] = [];
  let dirty = false;
  let idSeq = 0;

  const changed = (a: unknown[] | undefined, b: unknown[] | undefined) =>
    !a || !b || a.length !== b.length || b.some((v, i) => !Object.is(v, a[i]));

  const getInstance = (key: string): InstanceState => {
    let inst = instances.get(key);
    if (!inst) {
      inst = { states: [], memos: [], effectDeps: [], cleanups: [], si: 0, mi: 0, ei: 0 };
      instances.set(key, inst);
    }
    return inst;
  };

  const react = {
    lazy: () => 'LazyComponent',
    Suspense: 'Suspense',
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const inst = current!;
      const k = inst.si++;
      if (!(k in inst.states)) inst.states[k] = typeof init === 'function' ? (init as () => T)() : init;
      return [
        inst.states[k] as T,
        (next) => {
          const prev = inst.states[k] as T;
          const val = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
          if (!Object.is(prev, val)) {
            inst.states[k] = val;
            dirty = true;
          }
        },
      ];
    },
    useRef<T>(init: T): { current: T } {
      return react.useState({ current: init })[0];
    },
    useId(): string {
      return react.useState(() => `:r${idSeq++}:`)[0];
    },
    useMemo<T>(factory: () => T, deps?: unknown[]): T {
      const inst = current!;
      const k = inst.mi++;
      const slot = inst.memos[k];
      if (!slot || changed(slot.deps, deps)) {
        const next = { deps, value: factory() };
        inst.memos[k] = next;
        return next.value;
      }
      return slot.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      return react.useMemo(() => fn, deps);
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]): void {
      const inst = current!;
      const k = inst.ei++;
      if (changed(inst.effectDeps[k], deps)) {
        inst.effectDeps[k] = deps;
        pendingEffects.push({
          run: () => {
            inst.cleanups[k]?.();
            const cleanup = fn();
            inst.cleanups[k] = typeof cleanup === 'function' ? cleanup : undefined;
          },
        });
      }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]): void {
      react.useEffect(fn, deps);
    },
    createContext<T>(defaultValue: T) {
      return { defaultValue, Provider: 'ContextProvider' };
    },
    useContext<T>(ctx: { defaultValue: T }): T {
      return ctx.defaultValue;
    },
    createElement(type: unknown, props?: Record<string, unknown>, ...children: unknown[]): VNode {
      return { type, props: { ...props, children: children.length === 1 ? children[0] : children } };
    },
  };

  const jsx = (type: unknown, props?: Record<string, unknown>): VNode => ({ type, props });
  const iconProxy = new Proxy(
    {},
    {
      get: (_target, prop) => (prop === '__esModule' ? true : String(prop)),
    },
  );

  const loadFile = (absPath: string): Record<string, unknown> => {
    const resolved = path.resolve(absPath);
    const cached = moduleCache.get(resolved);
    if (cached) return cached;
    const code = ts.transpileModule(fs.readFileSync(resolved, 'utf8'), {
      fileName: path.basename(resolved),
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;
    const mod: Record<string, unknown> = {};
    moduleCache.set(resolved, mod);
    const req = (id: string): unknown => {
      const overridden = options?.overrideModule?.(id, resolved);
      if (overridden !== undefined) return overridden;
      if (id === '../../package.json') return JSON.parse(fs.readFileSync(path.resolve(resolved, '../../../package.json'), 'utf8')) as unknown;
      if (id === 'react') return { __esModule: true, default: react, ...react };
      if (id === 'react-dom') return { createPortal: (content: unknown) => content };
      if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
      if (id === 'lucide-react') return iconProxy;
      if (id === '@stelaxis/ui') return loadFile(UI_CMP_PATH);
      if (id === '@tanstack/react-query') return { useQuery: () => ({ data: { scopes: [] }, isPending: false, isError: false }) };
      if (id === 'react-router-dom') {
        return {
          Link: 'Link',
          useLocation: () => ({ pathname: options?.getPathname?.() ?? '/' }),
          useNavigate: () => (to: string) => options?.onNavigate?.(to),
        };
      }
      if (id === '../lib/hostDiscovery.js' || id === './hostDiscovery.js') return loadFile(DISCOVERY_PATH);
      if (id === '../lib/shellNavigation.js' || id === './shellNavigation.js') return loadFile(path.join(WEB_SRC, 'lib/shellNavigation.ts'));
      if (id === '../lib/spotlightSearch.js') return loadFile(path.join(WEB_SRC, 'lib/spotlightSearch.ts'));
      if (id === '../lib/theme.js') {
        return {
          useTheme: () => ({
            mode: 'light',
            resolved: 'light',
            setMode: (next: string) => options?.setThemeMode?.(next),
          }),
        };
      }
      if (id === '../lib/eventStream.js') return { useEventStream: () => ({ connected: true, subscribe: () => () => {} }) };
      if (id === '../lib/desktopBridge.js') {
        return {
          isTauriDesktop: () => false,
          minimizeWindow: async () => {},
          toggleMaximizeWindow: async () => {},
          closeOrHideWindow: async () => {},
          setCloseToTray: async () => {},
          confirmDesktopQuit: async () => {},
          cancelDesktopQuit: async () => {},
          onDesktopQuitRequested: async () => () => {},
        };
      }
      if (id === '../lib/useSidebarIcons.js') return { useSidebarIcons: () => () => 'Puzzle' };
      if (id === '../lib/pluginHost.js') return { HOST_ICONS: {}, PluginTopbarSlot: 'PluginTopbarSlot' };
      if (id === '../lib/api.js') return { apiFetch: async () => ({ scopes: [] }) };
      if (id === './quitGuardCheck.js') return { createQuitGuardController };
      if (id === './QuitSessionList.js') return loadFile(path.join(WEB_SRC, 'components/QuitSessionList.tsx'));
      if (id === './quitGuardSessions.js') return { getQuitSessionProtection, recheckQuitStopTargets };
      if (id === './SpotlightModal.js') return loadFile(SPOT_PATH);
      if (id === './ShellFeedback.js') return { ShellFeedback: 'ShellFeedback' };
      if (id === './SidebarVisitor.js') return { SidebarVisitor: 'SidebarVisitor' };
      if (id === './QuitGuardModal.js') return loadFile(QUIT_PATH);
      if (id === './components.js') return loadFile(UI_CMP_PATH);
      if (id === './overlays.js') return loadFile(path.join(UI_SRC, 'overlays.tsx'));
      throw new Error(`unexpected require(${id}) from ${resolved}`);
    };
    (new Function('exports', 'require', code) as (e: Record<string, unknown>, r: (id: string) => unknown) => void)(mod, req);
    return mod;
  };

  const renderComponent = <T>(key: string, fn: () => T): T => {
    const inst = getInstance(key);
    const prev = current;
    inst.si = 0;
    inst.mi = 0;
    inst.ei = 0;
    current = inst;
    try {
      return fn();
    } finally {
      current = prev;
    }
  };

  const flush = (renderAll: () => void, flushRaf: () => void): void => {
    for (let i = 0; i < 20; i += 1) {
      dirty = false;
      pendingEffects = [];
      renderAll();
      const tasks = pendingEffects;
      pendingEffects = [];
      for (const task of tasks) task.run();
      flushRaf();
      if (!dirty) return;
    }
  };

  const unmountInstance = (key: string): void => {
    const inst = instances.get(key);
    if (!inst) return;
    for (let i = inst.cleanups.length - 1; i >= 0; i -= 1) {
      inst.cleanups[i]?.();
      inst.cleanups[i] = undefined;
    }
    instances.delete(key);
  };

  const unmountAll = (): void => {
    for (const key of [...instances.keys()].reverse()) {
      unmountInstance(key);
    }
  };

  return { loadFile, renderComponent, flush, unmountInstance, unmountAll };
}

const mkSession = (name: string): ComputeSession => ({
  id: `id-${name}`,
  name,
  providerId: 'fixture',
  accountId: 'test-account',
  endpoint: `test-${name}`,
  startedAt: '2026-12-26T12:00:00.000Z',
  hardware: 'L4',
  status: 'running',
});

const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const tick = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise<void>((r) => setImmediate(r));
};

function findOptionElements(domCache: Map<string, MockElement>): MockElement[] {
  return [...domCache.values()].filter((el) => el.role === 'option');
}

function findInputElement(domCache: Map<string, MockElement>): MockElement | undefined {
  return [...domCache.values()].find((el) => el.role === 'combobox');
}

describe('Defect 5: SpotlightModal Tab-focus vs Enter mismatch, IME & empty filter', () => {
  it('keeps Enter tied to its selected command when a plugin is disabled', async () => {
    await withMockDom(({ win, doc, flushRaf }) => {
      const navs: string[] = [];
      const rt = createSharedRuntime();
      const { SpotlightModal } = rt.loadFile(SPOT_PATH) as unknown as SpotlightExports;
      const domCache = new Map<string, MockElement>();
      const plugin = {
        manifest: { id: 'ext.example', name: '示例', description: '', contributes: { navItems: [{ id: 'demo', label: '示例页面', path: '/p/ext.example', order: 10 }] } },
        enabled: true, status: 'active', loadedAt: 1,
      };
      const neighbor = { ...plugin, manifest: { ...plugin.manifest, id: 'ext.neighbor', contributes: {
        navItems: [{ id: 'neighbor', label: '示例页面二', path: '/p/ext.neighbor', order: 20 }],
      } } };
      const props = { open: true, onClose: () => {}, plugins: [plugin, neighbor], onNavigate: (p: string) => navs.push(p), onScanPlugins: () => {} };
      let rendered = new Map<string, MockElement>();
      const render = () => rt.flush(() => {
        rendered = syncDomTree(rt.renderComponent('spot', () => SpotlightModal(props)), doc, domCache).elements;
      }, flushRaf);
      render();
      const pluginOption = findOptionElements(rendered).find((row) => row.getAttribute('data-spot-id') === 'nav:ext.example:demo');
      expect(pluginOption).toBeDefined();
      const input = findNodes(rt.renderComponent('spot', () => SpotlightModal(props)), (node) => node.type === 'input')[0]!;
      (input.props?.onChange as (event: { target: { value: string } }) => void)({ target: { value: '示例页面' } });
      render();
      props.plugins = [{ ...plugin, enabled: false, status: 'disabled' }, neighbor];
      render();
      doc.activeElement = findInputElement(rendered) ?? null;
      dispatchKeyDown(win, doc, { key: 'Enter' });
      expect(navs).toEqual([]);
      expect(findOptionElements(rendered).some((row) => row.getAttribute('data-spot-id') === 'nav:ext.example:demo')).toBe(false);
      dispatchKeyDown(win, doc, { key: 'ArrowDown' });
      dispatchKeyDown(win, doc, { key: 'Enter' });
      expect(navs).toEqual(['/p/ext.neighbor']);
      rt.unmountAll();
    });
  });

  it('uses the declared training route and discards a late history response across reload', async () => {
    vi.useFakeTimers();
    try {
      await withMockDom(async ({ win, doc, flushRaf }) => {
        const paths: string[] = [];
        const deferred: Array<{ signal?: AbortSignal | null; resolve: (data: unknown) => void }> = [];
        const chosen: unknown[][] = [];
        const rt = createSharedRuntime();
        const { SpotlightModal } = rt.loadFile(SPOT_PATH) as unknown as SpotlightExports;
        const cache = new Map<string, MockElement>();
        const trainer = {
          enabled: true, status: 'active', loadedAt: 1, sourceType: 'user',
          manifest: { id: 'ext.trainer', name: '扩展训练', category: 'workload', entry: { client: 'client.mjs' }, contributes: {
            group: 'training', spotlight: { trainingCatalog: '/train-catalog' },
            navItems: [{ id: 'runs', label: '训练', order: 10, path: '/p/ext.trainer/workspace' }],
          } },
        };
        const props = {
          open: true, plugins: [trainer], onClose: () => {}, onScanPlugins: () => {},
          onNavigate: (...args: unknown[]) => chosen.push(args),
          host: {
            fetchJson: (path: string, init?: RequestInit) => {
              paths.push(path);
              if (path === '/api/plugins/ext.trainer/train-catalog') return Promise.resolve({ profiles: [], engines: [], datasets: [] });
              return new Promise<unknown>((resolve) => deferred.push({ resolve, signal: init?.signal }));
            },
            subscribe: () => () => {},
          },
        };
        let tree: VNode | null = null;
        let rendered = new Map<string, MockElement>();
        const render = () => rt.flush(() => {
          tree = rt.renderComponent('spot', () => SpotlightModal(props));
          rendered = syncDomTree(tree, doc, cache).elements;
        }, flushRaf);
        render();
        const field = findNodes(tree, (node) => node.type === 'input')[0]!;
        (field.props?.onChange as (event: { target: { value: string } }) => void)({ target: { value: '同名任务' } });
        render();
        await vi.advanceTimersByTimeAsync(120);
        expect(deferred).toHaveLength(1);
        expect(paths).toContain('/api/plugins/ext.trainer/train-catalog');
        expect(paths).toContain(`/api/ui/run-search?${new URLSearchParams({ pluginId: 'ext.trainer', q: '同名任务', limit: '30' })}`);
        props.plugins = [{ ...trainer, loadedAt: 2 }];
        render();
        expect(deferred[0]?.signal?.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(120);
        expect(deferred).toHaveLength(2);
        deferred[1]!.resolve({ runs: [{ id: 'run-002', title: '同名任务' }, { id: 'run-251', title: '同名任务' }] });
        await vi.advanceTimersByTimeAsync(0);
        deferred[0]!.resolve({ runs: [{ id: 'retired-id', title: '同名任务' }] });
        await vi.advanceTimersByTimeAsync(0);
        render();
        const options = findOptionElements(rendered);
        expect(options).toHaveLength(2);
        const older = options.find((option) => option.getAttribute('data-spot-id')?.includes('run-251'));
        expect(older).toBeDefined();
        older!.focus();
        dispatchKeyDown(win, doc, { key: 'Enter', target: older });
        expect(chosen).toEqual([['/p/ext.trainer/workspace', { kind: 'spotlight.run', payload: { runId: 'run-251' } }]]);
        rt.unmountAll();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('executes the focused option (插件中心 / 系统设置 / 扫描外部插件 / 深色主题) instead of index 0', async () => {
    await withMockDom(({ win, doc, flushRaf }) => {
      const navs: string[] = [];
      const scans: number[] = [];
      const modes: string[] = [];
      let closes = 0;
      const rt = createSharedRuntime({
        onNavigate: (p) => navs.push(p),
        setThemeMode: (m) => modes.push(m),
      });
      const { SpotlightModal } = rt.loadFile(SPOT_PATH) as unknown as SpotlightExports;
      const domCache = new Map<string, MockElement>();
      const triggerEl = createMockElement('button', doc, { 'aria-label': '搜索' });
      doc.activeElement = triggerEl;

      const props = {
        open: true,
        onClose: () => {
          closes += 1;
        },
        plugins: [],
        onNavigate: (p: string) => navs.push(p),
        onScanPlugins: () => scans.push(1),
      };

      const render = () => {
        rt.flush(() => {
          const tree = rt.renderComponent('spot', () => SpotlightModal(props));
          syncDomTree(tree, doc, domCache);
        }, flushRaf);
      };

      // Focus option 1 (插件中心) and press Enter
      render();
      const opts = findOptionElements(domCache);
      opts[1]!.focus();
      render();
      const enter1 = dispatchKeyDown(win, doc, { key: 'Enter', target: opts[1] });
      expect(navs).toEqual(['/plugins']);
      expect(opts.map((el) => el.attrs['data-spot-idx'])).toEqual(['0', '1', '2', '3', '4']);
      expect(scans).toHaveLength(0);
      expect(modes).toEqual([]);
      expect(closes).toBe(1);
      expect([enter1.defaultPrevented, enter1.propagationStopped]).toEqual([true, true]);

      // Rapid activeElement with data-spot-idx="2" (系统设置) before state re-render
      navs.length = 0;
      closes = 0;
      doc.activeElement = opts[2]!;
      const enter2 = dispatchKeyDown(win, doc, { key: 'Enter', target: opts[2] });
      expect(navs).toEqual(['/settings']);
      expect(scans).toHaveLength(0);
      expect(modes).toEqual([]);
      expect(closes).toBe(1);
      expect([enter2.defaultPrevented, enter2.propagationStopped]).toEqual([true, true]);

      // Focus option 3 (扫描外部插件) and press Enter
      navs.length = 0;
      closes = 0;
      opts[3]!.focus();
      render();
      dispatchKeyDown(win, doc, { key: 'Enter', target: opts[3] });
      expect(scans).toHaveLength(1);
      expect(navs).toEqual([]);
      expect(modes).toEqual([]);
      expect(closes).toBe(1);

      // Focus option 4 (切换深色主题) and press Enter
      scans.length = 0;
      closes = 0;
      opts[4]!.focus();
      render();
      dispatchKeyDown(win, doc, { key: 'Enter', target: opts[4] });
      expect(modes).toEqual(['dark']);
      expect(navs).toEqual([]);
      expect(scans).toHaveLength(0);
      expect(closes).toBe(1);

      // Closing restores focus to the previous trigger element
      props.open = false;
      render();
      expect(triggerEl.focusCalls).toBeGreaterThanOrEqual(1);
      rt.unmountAll();
    });
  });

  it('tracks ArrowDown/ArrowUp on search input, traps Tab, ignores IME Enter, and ignores empty filter Enter', async () => {
    await withMockDom(({ win, doc, flushRaf }) => {
      const navs: string[] = [];
      const scans: number[] = [];
      const modes: string[] = [];
      let closes = 0;
      let isOpen = true;
      const rt = createSharedRuntime({ setThemeMode: (m) => modes.push(m) });
      const { SpotlightModal } = rt.loadFile(SPOT_PATH) as unknown as SpotlightExports;
      const domCache = new Map<string, MockElement>();
      let lastTree: VNode | null = null;

      const render = () => {
        rt.flush(() => {
          lastTree = rt.renderComponent('spot', () =>
            SpotlightModal({
              open: isOpen,
              onClose: () => {
                closes += 1;
                isOpen = false;
              },
              plugins: [],
              onNavigate: (p: string) => navs.push(p),
              onScanPlugins: () => scans.push(1),
            }),
          );
          syncDomTree(lastTree, doc, domCache);
        }, flushRaf);
      };

      render();
      const inputEl = findInputElement(domCache)!;
      const opts = findOptionElements(domCache);
      expect(inputEl).toBeDefined();
      expect(opts.length).toBe(5);
      inputEl.focus();
      render();

      // ArrowDown x2 -> index 2 (系统设置), ArrowUp x1 -> index 1 (插件中心)
      dispatchKeyDown(win, doc, { key: 'ArrowDown', target: inputEl });
      render();
      dispatchKeyDown(win, doc, { key: 'ArrowDown', target: inputEl });
      render();
      dispatchKeyDown(win, doc, { key: 'ArrowUp', target: inputEl });
      render();

      // IME Enter must do nothing
      dispatchKeyDown(win, doc, { key: 'Enter', isComposing: true, target: inputEl });
      dispatchKeyDown(win, doc, { key: 'Enter', keyCode: 229, target: inputEl });
      expect([navs, scans, modes, closes]).toEqual([[], [], [], 0]);

      // Tab trap: Shift+Tab from first focusable wraps to last option; Tab from last wraps to input
      const shiftTab = dispatchKeyDown(win, doc, { key: 'Tab', shiftKey: true, target: inputEl });
      expect(shiftTab.defaultPrevented).toBe(true);
      expect(doc.activeElement).toBe(opts[4]);
      const fwdTab = dispatchKeyDown(win, doc, { key: 'Tab', target: opts[4] });
      expect(fwdTab.defaultPrevented).toBe(true);
      expect(doc.activeElement).toBe(inputEl);

      // Re-select index 1 via ArrowDown then Enter from input
      dispatchKeyDown(win, doc, { key: 'ArrowDown', target: inputEl });
      render();
      const enterEv = dispatchKeyDown(win, doc, { key: 'Enter', target: inputEl });
      expect([navs, scans, modes, closes]).toEqual([['/plugins'], [], [], 1]);
      expect([enterEv.defaultPrevented, enterEv.propagationStopped]).toEqual([true, true]);

      // Empty filter + Enter does nothing
      navs.length = 0;
      closes = 0;
      isOpen = true;
      render();
      const inputVNode = findNodes(lastTree, (n) => n.props?.role === 'combobox')[0]!;
      (inputVNode.props?.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'zzz-no-match-xyz' } });
      render();
      expect(findNodes(lastTree, (n) => n.props?.role === 'option')).toHaveLength(0);
      dispatchKeyDown(win, doc, { key: 'Enter', target: inputEl });
      expect([navs, scans, modes, closes]).toEqual([[], [], [], 0]);
      rt.unmountAll();
    });
  });
});

describe('Defect 4/5: SpotlightModal over Modal unified overlay stack', () => {
  it('blocks Escape and Enter (including empty filter) from leaking to underlying Modal', async () => {
    await withMockDom(({ win, doc, flushRaf }) => {
      let modalCloses = 0;
      let modalConfirms = 0;
      let spotCloses = 0;
      let spotOpen = true;
      const navs: string[] = [];
      const rt = createSharedRuntime();
      const { Modal } = rt.loadFile(UI_CMP_PATH) as unknown as UiModuleExports;
      const { SpotlightModal } = rt.loadFile(SPOT_PATH) as unknown as SpotlightExports;
      const modalCache = new Map<string, MockElement>();
      const spotCache = new Map<string, MockElement>();
      let spotTree: VNode | null = null;

      const renderAll = () => {
        rt.flush(() => {
          const modalTree = rt.renderComponent('modal', () =>
            Modal({
              open: true,
              title: '底层确认弹窗',
              onClose: () => {
                modalCloses += 1;
              },
              onConfirm: () => {
                modalConfirms += 1;
              },
              children: 'underlying modal',
            }),
          );
          spotTree = rt.renderComponent('spot', () =>
            SpotlightModal({
              open: spotOpen,
              onClose: () => {
                spotCloses += 1;
                spotOpen = false;
              },
              plugins: [],
              onNavigate: (p: string) => navs.push(p),
              onScanPlugins: () => {},
            }),
          );
          syncDomTree(modalTree, doc, modalCache);
          syncDomTree(spotTree, doc, spotCache);
        }, flushRaf);
      };

      renderAll();

      // Empty filter Enter in Spotlight MUST NOT trigger underlying Modal.onConfirm
      const inputVNode = findNodes(spotTree, (n) => n.props?.role === 'combobox')[0]!;
      (inputVNode.props?.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'no-such-item' } });
      renderAll();
      const inputEl = findInputElement(spotCache) ?? doc.body;
      doc.activeElement = inputEl;
      dispatchKeyDown(win, doc, { key: 'Enter', target: inputEl });
      expect(modalConfirms).toBe(0);
      expect(modalCloses).toBe(0);

      // Escape closes ONLY SpotlightModal, never underlying Modal
      dispatchKeyDown(win, doc, { key: 'Escape', target: inputEl });
      renderAll();
      expect(spotCloses).toBe(1);
      expect(modalCloses).toBe(0);
      expect(modalConfirms).toBe(0);

      // Re-open SpotlightModal, confirm an item with Enter -> never leaks to Modal.onConfirm
      spotOpen = true;
      renderAll();
      const reopenInput = findInputElement(spotCache) ?? doc.body;
      reopenInput.focus();
      renderAll();
      dispatchKeyDown(win, doc, { key: 'Enter', target: reopenInput });
      renderAll();
      expect(navs).toEqual(['/']);
      expect(spotCloses).toBe(2);
      expect(modalConfirms).toBe(0);
      expect(modalCloses).toBe(0);

      // Now that SpotlightModal is closed, Escape reaches underlying Modal normally
      dispatchKeyDown(win, doc, { key: 'Escape', target: doc.body });
      expect(modalCloses).toBe(1);
      rt.unmountAll();
    });
  });
});

describe('AppShell & QuitGuardModal Ctrl+K / Cmd+K blocking', () => {
  it('uses fixed module shortcuts and ignores IME and inactive destinations', async () => {
    await withMockDom(({ win, doc, flushRaf }) => {
      const destinations: string[] = [];
      const navigate = (path: string) => destinations.push(path);
      const rt = createSharedRuntime({
        onNavigate: navigate,
        overrideModule(id) {
          if (id === './QuitGuardEntry.js') return { QuitGuardEntry: () => null };
          if (id === './SpotlightModal.js') return { SpotlightModal: () => null };
          return undefined;
        },
      });
      const { AppShell } = rt.loadFile(SHELL_PATH) as unknown as AppShellExports;
      const slot = (id: string, category: string, group: string, order: number, enabled = true) => ({
        enabled, status: enabled ? 'active' : 'disabled', sourceType: 'user', loadedAt: 1,
        manifest: { id, name: id, category, entry: { client: 'client.mjs' }, contributes: {
          group, navItems: [{ id: 'entry', label: id, path: `/p/${id}/desk`, order }],
        } },
      });
      let plugins = [
        slot('ext.trainer-backup', 'workload', 'training', 20), slot('ext.data', 'dataset', 'training', 10, false),
        slot('ext.studio', 'workload', 'comfyui', 10), slot('ext.store', 'storage', 'storage', 10),
        slot('ext.pool', 'compute-provider', 'compute', 10), slot('ext.trainer', 'workload', 'training', 10),
      ];
      const render = () => rt.flush(() => rt.renderComponent('shell', () => AppShell({
        plugins, host: { navigate }, onScanPlugins: () => {}, children: 'body',
      })), flushRaf);
      render();
      for (const key of ['1', '2', '3', '4', '5', '6', ',']) dispatchKeyDown(win, doc, { key, ctrlKey: true });
      dispatchKeyDown(win, doc, { key: '6', ctrlKey: true, isComposing: true });
      expect(destinations).toEqual(['/', '/p/ext.trainer/desk', '/p/ext.studio/desk', '/p/ext.store/desk', '/p/ext.pool/desk', '/settings']);
      plugins = plugins.map((entry) => entry.manifest.id === 'ext.trainer' ? { ...entry, enabled: false, status: 'disabled' } : entry);
      render();
      dispatchKeyDown(win, doc, { key: '2', ctrlKey: true });
      expect(destinations.at(-1)).toBe('/p/ext.trainer-backup/desk');
      rt.unmountAll();
    });
  });

  it('blocks Ctrl+K, Cmd+K, and topbar search button while QuitGuardModal is active, and closes open Spotlight immediately', async () => {
    await withMockDom(({ win, doc, flushRaf }) => {
      const QuitStub = () => null;
      const rt = createSharedRuntime({
        overrideModule: (id) => {
          if (id === './QuitGuardEntry.js') return { QuitGuardEntry: QuitStub };
          return undefined;
        },
      });
      const { AppShell } = rt.loadFile(SHELL_PATH) as unknown as AppShellExports;
      let shellTree: VNode | null = null;
      const renderShell = () => {
        rt.flush(() => {
          shellTree = rt.renderComponent('shell', () =>
            AppShell({
              plugins: [],
              host: {},
              onScanPlugins: () => {},
              children: 'body',
            }),
          );
        }, flushRaf);
      };
      const getSpotOpen = () => findNodes(shellTree, (n) => n.type === 'LazyComponent' && typeof n.props?.onScanPlugins === 'function').length > 0;
      const getOnActiveChange = () =>
        findNodes(shellTree, (n) => n.type === QuitStub)[0]?.props?.onActiveChange as ((active: boolean) => void) | undefined;

      renderShell();
      expect(getSpotOpen()).toBe(false);

      // Normal state: Ctrl+K opens Spotlight
      dispatchKeyDown(win, doc, { key: 'k', ctrlKey: true });
      renderShell();
      expect(getSpotOpen()).toBe(true);

      // AppShell must wire QuitGuardModal.onActiveChange
      const onActiveChange = getOnActiveChange();
      expect(typeof onActiveChange).toBe('function');

      // QuitGuardModal becomes active -> open Spotlight MUST close immediately
      onActiveChange?.(true);
      renderShell();
      expect(getSpotOpen()).toBe(false);

      // While QuitGuardModal is active, Ctrl+K, Cmd+K, and search button MUST NOT open Spotlight
      dispatchKeyDown(win, doc, { key: 'k', ctrlKey: true });
      renderShell();
      expect(getSpotOpen()).toBe(false);

      dispatchKeyDown(win, doc, { key: 'k', metaKey: true });
      renderShell();
      expect(getSpotOpen()).toBe(false);

      const searchBtn = findNodes(shellTree, (n) => n.type === 'button' && n.props?.['aria-label'] === '搜索')[0]!;
      expect(searchBtn).toBeDefined();
      (searchBtn.props?.onClick as () => void)();
      renderShell();
      expect(getSpotOpen()).toBe(false);

      // After QuitGuardModal returns inactive, Ctrl+K works again
      onActiveChange?.(false);
      renderShell();
      dispatchKeyDown(win, doc, { key: 'k', ctrlKey: true });
      renderShell();
      expect(getSpotOpen()).toBe(true);
      rt.unmountAll();
    });
  });

  it('reports active = open || checking || confirming || stopping from real QuitGuardModal via onActiveChange', async () => {
    await withMockDom(async ({ flushRaf }) => {
      const sessionsGate = deferred<SessionsReply>();
      const stopGate = deferred();
      const confirmGate = deferred();
      let quitHandler: (() => void) | null = null;
      const activeChanges: boolean[] = [];

      const rt = createSharedRuntime({
        overrideModule: (id) => {
          if (id === '../lib/toast.js') return { useToast: () => ({ toast: () => {} }) };
          if (id === '../lib/desktopBridge.js') {
            return {
              setCloseToTray: () => {},
              onDesktopQuitRequested: async (fn: () => void) => {
                quitHandler = fn;
                return () => {
                  if (quitHandler === fn) quitHandler = null;
                };
              },
              confirmDesktopQuit: () => confirmGate.promise,
              cancelDesktopQuit: async () => {},
              getDesktopQuitRequest: () => 'test-request',
              validateDesktopQuitRequest: async () => true,
            };
          }
          if (id === '../lib/api.js') {
            return {
              apiFetch: async (url: string) => {
                if (url === '/api/core/settings') return { scopes: [] };
                if (url === '/api/core/health') return { ok: true, runsActive: 0 };
                if (url === '/api/core/compute/sessions?fresh=1') return sessionsGate.promise;
                if (url === '/api/core/compute/stop') return stopGate.promise;
                throw new Error(`unexpected url: ${url}`);
              },
            };
          }
          return undefined;
        },
      });
      const { QuitGuardModal } = rt.loadFile(QUIT_PATH) as unknown as QuitGuardExports;
      let tree: VNode | null = null;
      const render = () => {
        rt.flush(() => {
          tree = rt.renderComponent('quit', () =>
            QuitGuardModal({
              onActiveChange: (active: boolean) => {
                activeChanges.push(active);
              },
            }),
          );
        }, flushRaf);
      };

      render();
      await tick();
      expect(activeChanges.at(-1)).toBe(false);

      // checking state
      quitHandler?.();
      await tick();
      render();
      expect(activeChanges.at(-1)).toBe(true);

      // open state (prompt with billing session)
      sessionsGate.resolve({ complete: true, sessions: [mkSession('gpu-a')], errors: [] });
      await tick();
      render();
      expect(activeChanges.at(-1)).toBe(true);

      // stopping state
      const stopBtn = findNodes(tree, (n) => textOf(n) === '全部停卡并退出' && typeof n.props?.onClick === 'function')[0]!;
      expect(stopBtn).toBeDefined();
      const stopPromise = (stopBtn.props?.onClick as () => Promise<void>)();
      await tick();
      render();
      expect(activeChanges.at(-1)).toBe(true);

      // confirming state (open=false, confirming=true)
      stopGate.resolve();
      await tick();
      render();
      expect(activeChanges.at(-1)).toBe(true);

      // finished -> inactive
      confirmGate.resolve();
      await stopPromise;
      await tick();
      render();
      expect(activeChanges.at(-1)).toBe(false);
      rt.unmountAll();
    });
  });

  it('blocks Ctrl+K, Cmd+K, and topbar search button while a locked Modal is open on the overlay stack', async () => {
    await withMockDom(({ win, doc, flushRaf }) => {
      const QuitStub = () => null;
      let locked = true;
      let modalOpen = true;
      const rt = createSharedRuntime({
        overrideModule: (id) => {
          if (id === './QuitGuardEntry.js') return { QuitGuardEntry: QuitStub };
          return undefined;
        },
      });
      const ui = rt.loadFile(UI_CMP_PATH) as unknown as UiModuleExports;
      const { AppShell } = rt.loadFile(SHELL_PATH) as unknown as AppShellExports;
      const modalCache = new Map<string, MockElement>();
      let shellTree: VNode | null = null;

      const renderAll = () => {
        rt.flush(() => {
          const modalTree = rt.renderComponent('locked-modal', () =>
            ui.Modal({
              open: modalOpen,
              title: '不可中断操作',
              closeDisabled: locked,
              onClose: () => {},
              children: 'busy',
            }),
          );
          shellTree = rt.renderComponent('shell', () =>
            AppShell({
              plugins: [],
              host: {},
              onScanPlugins: () => {},
              children: 'body',
            }),
          );
          syncDomTree(modalTree, doc, modalCache);
        }, flushRaf);
      };
      const getSpotOpen = () => findNodes(shellTree, (n) => n.type === 'LazyComponent' && typeof n.props?.onScanPlugins === 'function').length > 0;

      renderAll();

      // With locked Modal open, Ctrl+K / Cmd+K / search button MUST NOT open Spotlight
      dispatchKeyDown(win, doc, { key: 'k', ctrlKey: true });
      renderAll();
      expect(getSpotOpen()).toBe(false);

      dispatchKeyDown(win, doc, { key: 'k', metaKey: true });
      renderAll();
      expect(getSpotOpen()).toBe(false);

      const searchBtn = findNodes(shellTree, (n) => n.type === 'button' && n.props?.['aria-label'] === '搜索')[0]!;
      (searchBtn.props?.onClick as () => void)();
      renderAll();
      expect(getSpotOpen()).toBe(false);

      expect(typeof ui.hasLockedOverlay).toBe('function');
      expect(ui.hasLockedOverlay?.()).toBe(true);

      // Unlocking modal clears locked state and restores Ctrl+K
      locked = false;
      renderAll();
      expect(ui.hasLockedOverlay?.()).toBe(false);
      dispatchKeyDown(win, doc, { key: 'k', ctrlKey: true });
      renderAll();
      expect(getSpotOpen()).toBe(true);

      modalOpen = false;
      renderAll();
      rt.unmountAll();
    });
  });
});

it('hands a quit request received during lazy loading to exactly one active modal consumer', async () => {
  let receive: (() => void) | undefined;
  let nativeSubscriptions = 0;
  let current = 'first';
  const ModalStub = () => null;
  const toast = () => {};
  const rt = createSharedRuntime({
    overrideModule(id) {
      if (id === './QuitGuardModal.js') return { QuitGuardModal: ModalStub };
      if (id === '../lib/toast.js') return { useToast: () => ({ toast }) };
      if (id === '../lib/desktopBridge.js') return {
        getDesktopQuitRequest: () => current,
        cancelDesktopQuit: async () => {},
        onDesktopQuitRequested: async (handler: () => void) => {
          nativeSubscriptions++;
          receive = handler;
          return () => { receive = undefined; };
        },
      };
      return undefined;
    },
  });
  const { QuitGuardEntry } = rt.loadFile(path.join(WEB_SRC, 'components/QuitGuardEntry.tsx')) as {
    QuitGuardEntry: (props: { onActiveChange: (active: boolean) => void }) => VNode | null;
  };
  const active: boolean[] = [];
  let output: VNode | null = null;
  const render = () => rt.flush(() => {
    output = rt.renderComponent('quit-entry', () => QuitGuardEntry({ onActiveChange: value => active.push(value) }));
  }, () => {});
  render();
  expect(output).toBeNull();
  receive?.();
  current = 'replacement';
  receive?.();
  await tick();
  render();
  const view = output as VNode | null;
  expect(view?.type).toBe(ModalStub);
  const subscription = view?.props?.subscribeToQuit as (handler: () => void) => Promise<() => void>;
  const received: string[] = [];
  const unsubscribe = await subscription(() => received.push(current));
  expect(received).toEqual(['replacement']);
  expect(nativeSubscriptions).toBe(1);
  expect(active).toContain(true);
  unsubscribe();
  rt.unmountAll();
});
