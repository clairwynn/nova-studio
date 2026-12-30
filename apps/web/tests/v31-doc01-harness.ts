import fs from 'node:fs';
import ts from 'typescript';

export const PORTAL = Symbol('Portal');
export const FRAGMENT = Symbol('Fragment');

export type Dict = Record<string, unknown>;
export type CompFn = (props: Dict) => unknown;
export interface VNode { type: unknown; key: string | number | null; props: Dict }
interface Inst {
  id: string; states: unknown[]; memos: { deps?: unknown[]; value: unknown }[];
  effectDeps: (unknown[] | undefined)[]; cleanups: ((() => void) | undefined)[];
}

export const isVNode = (v: unknown): v is VNode => typeof v === 'object' && v !== null && 'type' in v && 'props' in v;

export const textOf = (n: unknown): string => typeof n === 'string' || typeof n === 'number'
  ? String(n) : Array.isArray(n) ? n.map(textOf).join('') : isVNode(n) ? textOf(n.props.children) : '';

export const findNodes = (root: unknown, pred: (n: VNode) => boolean): VNode[] => {
  const out: VNode[] = [];
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (!isVNode(n)) return;
    if (pred(n)) out.push(n);
    walk(n.props.children);
  };
  walk(root);
  return out;
};

const depsChanged = (a?: unknown[], b?: unknown[]) => !a || !b || a.length !== b.length || b.some((v, i) => !Object.is(v, a[i]));

export const transpileFile = (file: string): string => ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;

export const deferred = <T>() => {
  let resolve!: (v: T) => void;
  return { promise: new Promise<T>((r) => { resolve = r; }), resolve };
};

export const tick = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  await new Promise<void>((r) => setImmediate(r));
};

export function createTreeHarness() {
  const instances = new Map<string, Inst>();
  const icons = new Proxy({}, { get: (_t, p) => (p === '__esModule' ? true : String(p)) });
  let active: Inst | null = null;
  let [si, mi, ei, dirty, idSeq] = [0, 0, 0, true, 0];
  let visited = new Set<string>();
  let pending: { inst: Inst; idx: number; fn: () => void | (() => void) }[] = [];
  const jsx = (type: unknown, props?: Dict | null, key?: string | number | null): VNode => ({ type, key: key ?? null, props: props ?? {} });
  const react = {
    Fragment: FRAGMENT,
    lazy: () => 'LazyComponent',
    Suspense: 'Suspense',
    useState<T>(init: T | (() => T)): [T, (next: T | ((p: T) => T)) => void] {
      const inst = active!; const k = si++;
      if (!(k in inst.states)) inst.states[k] = typeof init === 'function' ? (init as () => T)() : init;
      return [inst.states[k] as T, (next) => {
        const prev = inst.states[k] as T;
        const val = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        if (!Object.is(prev, val)) { inst.states[k] = val; dirty = true; }
      }];
    },
    useRef<T>(init: T): { current: T } { return react.useState(() => ({ current: init }))[0]; },
    useId: () => react.useState(() => `:r${idSeq++}:`)[0],
    useMemo<T>(fn: () => T, deps?: unknown[]): T {
      const inst = active!; const k = mi++;
      if (!inst.memos[k] || depsChanged(inst.memos[k]?.deps, deps)) inst.memos[k] = { deps, value: fn() };
      return inst.memos[k]!.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T { return react.useMemo(() => fn, deps); },
    useEffect(fn: () => void | (() => void), deps?: unknown[]): void {
      const inst = active!; const k = ei++;
      if (depsChanged(inst.effectDeps[k], deps)) { inst.effectDeps[k] = deps; pending.push({ inst, idx: k, fn }); }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]): void { react.useEffect(fn, deps); },
    createContext<T>(def: T) { return { _def: def, Provider: 'ContextProvider' }; },
    useContext<T>(ctx: { _def: T }) { return ctx._def; },
  };
  const evalMod = (file: string, extra: Record<string, unknown> = {}): Dict => {
    const mod: Dict = {};
    const req = (id: string): unknown => {
      if (id in extra) return extra[id];
      if (id === 'react') return { __esModule: true, default: react, ...react };
      if (id === 'react-dom') return { createPortal: (children: unknown, target: unknown) => ({ type: PORTAL, key: null, props: { target, children } }) };
      if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: FRAGMENT };
      if (id === 'lucide-react') return icons;
      throw new Error(`unexpected require(${id})`);
    };
    (new Function('exports', 'require', transpileFile(file)) as (e: Dict, r: (id: string) => unknown) => void)(mod, req);
    return mod;
  };
  const expand = (node: unknown, p: string): unknown => {
    if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) return node.map((c, i) => expand(c, `${p}/${isVNode(c) && c.key != null ? `k:${c.key}` : `i:${i}`}`));
    if (!isVNode(node)) return null;
    if (node.type === FRAGMENT) return expand(node.props.children, p);
    if (typeof node.type === 'function') {
      const key = `${p}@${(node.type as CompFn).name || 'fn'}`;
      visited.add(key);
      let inst = instances.get(key);
      if (!inst) { inst = { id: key, states: [], memos: [], effectDeps: [], cleanups: [] }; instances.set(key, inst); }
      const [pa, ps, pm, pe] = [active, si, mi, ei];
      [active, si, mi, ei] = [inst, 0, 0, 0];
      let out: unknown;
      try { out = (node.type as CompFn)(node.props); } finally { [active, si, mi, ei] = [pa, ps, pm, pe]; }
      return expand(out, key);
    }
    return { type: node.type, key: node.key, props: { ...node.props, ...('children' in node.props ? { children: expand(node.props.children, `${p}/c`) } : {}) } };
  };
  const render = (root: () => VNode): unknown => {
    let tree: unknown;
    for (let pass = 0; pass < 15; pass++) {
      dirty = false; visited = new Set(); pending = [];
      tree = expand(root(), 'root');
      for (const [k, inst] of [...instances]) {
        if (visited.has(k)) continue;
        for (let i = inst.cleanups.length - 1; i >= 0; i--) inst.cleanups[i]?.();
        instances.delete(k);
      }
      for (const eff of pending) {
        if (!instances.has(eff.inst.id)) continue;
        eff.inst.cleanups[eff.idx]?.();
        const c = eff.fn();
        eff.inst.cleanups[eff.idx] = typeof c === 'function' ? c : undefined;
      }
      if (!dirty) break;
    }
    return tree;
  };
  const unmount = () => { for (const inst of instances.values()) inst.cleanups.forEach((c) => c?.()); instances.clear(); };
  return { react, evalMod, render, unmount, jsx };
}
