import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient } from '@tanstack/react-query';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import type { SettingsField } from '@stelaxis/plugin-sdk';

type Dict = Record<string, unknown>;
type HookCleanup = (() => void) | undefined;
type ComponentFn = (props: Dict) => unknown;

interface VNode {
  type: unknown;
  key?: string | number | null;
  props: Dict;
}

interface ComponentInstance {
  id: string;
  states: unknown[];
  memos: { deps: unknown[] | undefined; value: unknown }[];
  effectDeps: (unknown[] | undefined)[];
  cleanups: HookCleanup[];
  idBase: number;
}

interface SettingsScopeFixture {
  scope: string;
  title: string;
  description: string;
  fields: SettingsField[];
  values: Dict;
}

interface SettingsReply {
  scopes: SettingsScopeFixture[];
}

interface PutCall {
  url: string;
  payload: Dict;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

interface ApiInit {
  method?: string;
  body?: string;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SETTINGS_PATH = path.resolve(HERE, '../src/pages/SettingsPage.tsx');
const UI_SRC_DIR = path.resolve(HERE, '../../../packages/ui/src');
const SCOPE_ID = 'sample-ext';
const SETTINGS_URL = '/api/core/settings';
const SCOPE_PUT_URL = `/api/core/settings/${encodeURIComponent(SCOPE_ID)}`;
const REDACTED = '__REDACTED__';

const SECRET_FIELD: SettingsField = {
  key: 'pass',
  label: '访问密钥',
  type: 'password',
  secret: true,
  placeholder: '输入新密钥',
};

const TEXT_FIELD: SettingsField = {
  key: 'endpoint',
  label: '服务地址',
  type: 'text',
  placeholder: 'https://example.invalid',
};

const makeScope = (fields: SettingsField[], values: Dict): SettingsScopeFixture => ({
  scope: SCOPE_ID,
  title: '示例扩展',
  description: '隔离测试作用域',
  fields,
  values: { ...values },
});

const deferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const isVNode = (value: unknown): value is VNode =>
  typeof value === 'object' && value !== null && 'type' in value && 'props' in value;

const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined): boolean =>
  !prev || !next || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]));

const textOf = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return isVNode(node) ? textOf(node.props.children) : '';
};

const findNodes = (root: unknown, pred: (node: VNode) => boolean): VNode[] => {
  const out: VNode[] = [];
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) {
      n.forEach(walk);
      return;
    }
    if (!isVNode(n)) return;
    if (pred(n)) out.push(n);
    walk(n.props.children);
  };
  walk(root);
  return out;
};

const transpile = (filePath: string): string =>
  ts.transpileModule(fs.readFileSync(filePath, 'utf8'), {
    fileName: filePath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;

const SETTINGS_JS = transpile(SETTINGS_PATH);
const UI_JS_CACHE = new Map<string, string>();
const loadUiCode = (relFile: string): string => {
  const cached = UI_JS_CACHE.get(relFile);
  if (cached) return cached;
  const compiled = transpile(path.join(UI_SRC_DIR, relFile));
  UI_JS_CACHE.set(relFile, compiled);
  return compiled;
};

const evalCjs = (code: string, req: (id: string) => unknown): Dict => {
  const mod: Dict = {};
  (new Function('exports', 'require', code) as (e: Dict, r: (id: string) => unknown) => void)(mod, req);
  return mod;
};

const tick = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
};

const createIconStub = (): unknown =>
  new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === '__esModule') return true;
        if (prop === 'then' || typeof prop === 'symbol') return undefined;
        return () => null;
      },
    },
  );

interface HarnessOptions {
  queryClient: QueryClient;
  onGet: (call: number) => Promise<SettingsReply>;
  onPut: (call: number, payload: Dict, url: string) => Promise<{ values?: Dict }>;
}

function createSettingsHarness(options: HarnessOptions) {
  const instances = new Map<string, ComponentInstance>();
  const toasts: { level: string; title: string; detail?: string }[] = [];
  const putCalls: PutCall[] = [];
  const getCalls: string[] = [];
  let activeInst: ComponentInstance | null = null;
  let si = 0;
  let mi = 0;
  let ei = 0;
  let idi = 0;
  let nextInstId = 0;
  let dirty = true;
  let rendering = false;
  let mounted = true;
  let currentTree: unknown = null;
  let pendingEffects: { inst: ComponentInstance; idx: number; fn: () => void | (() => void) }[] = [];
  let visited = new Set<string>();

  const requireInst = (): ComponentInstance => {
    if (!activeInst) throw new Error('Hook invoked outside render');
    return activeInst;
  };

  const react = {
    Fragment: Symbol('Fragment'),
    createElement(type: unknown, props: Dict | null | undefined, ...children: unknown[]): VNode {
      const nextProps: Dict = props ? { ...props } : {};
      const key = (nextProps.key as string | number | null | undefined) ?? null;
      if ('key' in nextProps) delete nextProps.key;
      if (children.length === 1) nextProps.children = children[0];
      else if (children.length > 1) nextProps.children = children;
      return { type, key, props: nextProps };
    },
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const inst = requireInst();
      const k = si++;
      if (!(k in inst.states)) {
        inst.states[k] = typeof init === 'function' ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)): void => {
        const prev = inst.states[k] as T;
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        if (!Object.is(prev, resolved)) {
          inst.states[k] = resolved;
          if (mounted) dirty = true;
        }
      };
      return [inst.states[k] as T, setState];
    },
    useRef<T>(init: T): { current: T } {
      return react.useState(() => ({ current: init }))[0];
    },
    useId(): string {
      const inst = requireInst();
      const idx = idi++;
      return `:r${inst.idBase}-${idx}:`;
    },
    useMemo<T>(factory: () => T, deps?: unknown[]): T {
      const inst = requireInst();
      const k = mi++;
      const prev = inst.memos[k];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        inst.memos[k] = { deps, value };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      return react.useMemo(() => fn, deps);
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]): void {
      const inst = requireInst();
      const k = ei++;
      if (depsChanged(inst.effectDeps[k], deps)) {
        inst.effectDeps[k] = deps;
        pendingEffects.push({ inst, idx: k, fn });
      }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]): void {
      react.useEffect(fn, deps);
    },
  };

  const jsx = (type: unknown, props: Dict | null | undefined, key?: string | number | null): VNode => ({
    type,
    key: key ?? null,
    props: props ?? {},
  });

  const uiCache = new Map<string, Dict>();
  const iconStub = createIconStub();
  const loadUi = (relFile: string): Dict => {
    const cached = uiCache.get(relFile);
    if (cached) return cached;
    const mod = evalCjs(loadUiCode(relFile), (id) => {
      if (id === 'react') return { __esModule: true, default: react, ...react };
      if (id === 'react-dom') return { createPortal: (content: unknown) => content };
      if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: react.Fragment };
      if (id === 'lucide-react') return iconStub;
      if (id === './components.js') return loadUi('components.tsx');
      if (id === './overlays.js') return loadUi('overlays.tsx');
      if (id === './InfoTooltip.js') return loadUi('InfoTooltip.tsx');
      throw new Error(`Unexpected UI require: ${id}`);
    });
    uiCache.set(relFile, mod);
    return mod;
  };

  const stelaxisUi: Dict = {
    ...loadUi('components.tsx'),
    ...loadUi('InfoTooltip.tsx'),
    ...loadUi('schemaForm.tsx'),
  };

  const queryClient = options.queryClient;
  const reactQuery = {
    useQueryClient: () => queryClient,
    useQuery<T>(opts: { queryKey: readonly unknown[]; queryFn: () => Promise<T> }) {
      const [, bump] = react.useState(0);
      const keyHash = JSON.stringify(opts.queryKey);
      const aliveRef = react.useRef(true);
      const fnRef = react.useRef(opts.queryFn);
      fnRef.current = opts.queryFn;
      const fetchedRef = react.useRef<string | null>(null);

      react.useEffect(() => {
        aliveRef.current = true;
        const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
          if (!aliveRef.current) return;
          if (JSON.stringify(event.query.queryKey) === keyHash) {
            bump((n) => n + 1);
          }
        });
        if (fetchedRef.current !== keyHash) {
          fetchedRef.current = keyHash;
          void queryClient
            .fetchQuery({
              queryKey: opts.queryKey,
              queryFn: () => fnRef.current(),
            })
            .catch(() => {
              // Surface error via queryClient state instead of unhandled rejection.
            });
        }
        return () => {
          aliveRef.current = false;
          unsubscribe();
        };
      }, [keyHash]);

      const state = queryClient.getQueryState<T>(opts.queryKey);
      return {
        data: state?.data,
        error: state?.error ?? null,
        isLoading: state?.data === undefined && state?.status === 'pending',
        isFetching: state?.fetchStatus === 'fetching',
        isError: state?.status === 'error',
        isSuccess: state?.status === 'success',
        refetch: () =>
          queryClient.fetchQuery({
            queryKey: opts.queryKey,
            queryFn: () => fnRef.current(),
          }),
      };
    },
  };

  const apiFetch = async (url: string, init?: ApiInit): Promise<unknown> => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === SETTINGS_URL && method === 'GET') {
      getCalls.push(url);
      return options.onGet(getCalls.length);
    }
    if (url === SCOPE_PUT_URL && method === 'PUT') {
      const payload = JSON.parse(init?.body ?? '{}') as Dict;
      putCalls.push({ url, payload });
      return options.onPut(putCalls.length, payload, url);
    }
    throw new Error(`Unexpected isolated apiFetch call: ${method} ${url}`);
  };

  const settingsMod = evalCjs(SETTINGS_JS, (id) => {
    if (id === 'react') return { __esModule: true, default: react, ...react };
    if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: react.Fragment };
    if (id === '@tanstack/react-query') return reactQuery;
    if (id === 'lucide-react') return iconStub;
    if (id === '@stelaxis/ui') return stelaxisUi;
    if (id === '../lib/api.js') return { apiFetch };
    if (id === '../lib/desktopBridge.js') return { isTauriDesktop: () => false, backgroundNotificationsEnabled: () => false, pickDirectory: async () => null, pickFile: async () => null };
    if (id === '../lib/theme.js') return { useTheme: () => ({ setMode: () => {} }) };
    if (id === '../lib/toast.js') {
      return {
        useToast: () => ({
          toast: (level: string, title: string, detail?: string) => {
            toasts.push({ level, title, detail });
          },
        }),
      };
    }
    throw new Error(`Unexpected SettingsPage require: ${id}`);
  });

  const SettingsPage = settingsMod.SettingsPage as ComponentFn;

  const expand = (node: unknown, pathKey: string): unknown => {
    if (node == null || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) {
      return node.map((child, idx) => {
        const slot = isVNode(child) && child.key != null ? `k:${String(child.key)}` : `i:${idx}`;
        return expand(child, `${pathKey}/${slot}`);
      });
    }
    if (!isVNode(node)) return null;
    if (node.type === react.Fragment) return expand(node.props.children, pathKey);
    if (typeof node.type === 'function') {
      const comp = node.type as ComponentFn;
      const instKey = `${pathKey}@${comp.name || 'anon'}`;
      visited.add(instKey);
      let inst = instances.get(instKey);
      if (!inst) {
        inst = { id: instKey, states: [], memos: [], effectDeps: [], cleanups: [], idBase: nextInstId++ };
        instances.set(instKey, inst);
      }
      const prevInst = activeInst;
      const [prevSi, prevMi, prevEi, prevIdi] = [si, mi, ei, idi];
      activeInst = inst;
      si = 0;
      mi = 0;
      ei = 0;
      idi = 0;
      let output: unknown;
      try {
        output = comp(node.props);
      } finally {
        activeInst = prevInst;
        si = prevSi;
        mi = prevMi;
        ei = prevEi;
        idi = prevIdi;
      }
      return expand(output, instKey);
    }
    const nextProps: Dict = { ...node.props };
    if ('children' in node.props) nextProps.children = expand(node.props.children, `${pathKey}/c`);
    return { type: node.type, key: node.key ?? null, props: nextProps };
  };

  const cleanupRemoved = (): void => {
    for (const [key, inst] of [...instances.entries()]) {
      if (visited.has(key)) continue;
      for (let i = inst.cleanups.length - 1; i >= 0; i -= 1) {
        inst.cleanups[i]?.();
        inst.cleanups[i] = undefined;
      }
      instances.delete(key);
    }
  };

  const renderOnce = (): unknown => {
    if (rendering) throw new Error('Nested render detected');
    rendering = true;
    dirty = false;
    visited = new Set<string>();
    pendingEffects = [];
    try {
      currentTree = expand(jsx(SettingsPage, {}), 'root');
      cleanupRemoved();
      const effects = pendingEffects;
      pendingEffects = [];
      for (const eff of effects) {
        if (!instances.has(eff.inst.id)) continue;
        eff.inst.cleanups[eff.idx]?.();
        const cleanup = eff.fn();
        eff.inst.cleanups[eff.idx] = typeof cleanup === 'function' ? cleanup : undefined;
      }
    } finally {
      rendering = false;
    }
    return currentTree;
  };

  const flush = (): unknown => {
    let passes = 0;
    while (dirty || passes === 0) {
      passes += 1;
      if (passes > 25) throw new Error('Render loop exceeded 25 passes');
      renderOnce();
    }
    return currentTree;
  };

  const settle = async (): Promise<unknown> => {
    flush();
    for (let i = 0; i < 4; i += 1) {
      await tick();
      if (dirty || pendingEffects.length > 0) flush();
    }
    return currentTree;
  };

  const tree = (): unknown => (dirty ? flush() : currentTree);

  const getButton = (label: string): VNode | undefined =>
    findNodes(tree(), (n) => n.type === 'button' && textOf(n) === label)[0];

  const getInput = (type: 'password' | 'text'): VNode => {
    const found = findNodes(tree(), (n) => n.type === 'input' && n.props.type === type)[0];
    expect(found, `missing input[type="${type}"]`).toBeDefined();
    return found!;
  };

  const hasBadge = (label: string): boolean =>
    findNodes(tree(), (n) => n.type === 'span' && textOf(n) === label).length > 0;

  const getAlertText = (): string =>
    findNodes(tree(), (n) => n.props.role === 'alert').map(textOf).join(' | ');

  const changeInput = async (type: 'password' | 'text', value: string): Promise<void> => {
    const input = getInput(type);
    const handler = input.props.onChange as (e: { target: { value: string } }) => void;
    handler({ target: { value } });
    await settle();
  };

  const clickButton = async (label: string): Promise<void> => {
    const btn = getButton(label);
    expect(btn, `missing button "${label}"`).toBeDefined();
    const handler = btn!.props.onClick as () => unknown;
    handler();
    await settle();
  };

  const unmount = (): void => {
    mounted = false;
    for (const inst of instances.values()) {
      for (let i = inst.cleanups.length - 1; i >= 0; i -= 1) {
        inst.cleanups[i]?.();
        inst.cleanups[i] = undefined;
      }
    }
    instances.clear();
  };

  return {
    settle,
    flush,
    getButton,
    getInput,
    hasBadge,
    getAlertText,
    changeInput,
    clickButton,
    unmount,
    putCalls,
    getCalls,
    toasts,
  };
}

const makeQueryClient = (): QueryClient =>
  new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: Infinity,
      },
    },
  });

describe('SettingsPage + SchemaForm 0018 interactive draft/save race & secret lifecycle', () => {
  it('retains newer secret draft and 未保存 badge across revert-edit-save race and SSE settings.changed refetch', async () => {
    const queryClient = makeQueryClient();
    const putA = deferred<{ values?: Dict }>();
    const putB = deferred<{ values?: Dict }>();
    let serverValues: Dict = { pass: REDACTED };

    const h = createSettingsHarness({
      queryClient,
      onGet: async () => ({ scopes: [makeScope([SECRET_FIELD], serverValues)] }),
      onPut: async (call) => (call === 1 ? putA.promise : putB.promise),
    });

    try {
      await h.settle();
      expect(String(h.getInput('password').props.value)).toBe('');
      expect(String(h.getInput('password').props.placeholder)).toContain('已安全保存');
      expect(h.getButton('清除')).toBeDefined();
      expect(h.hasBadge('未保存')).toBe(false);

      await h.changeInput('password', 'first-secret-A');
      expect(h.getInput('password').props.value).toBe('first-secret-A');
      expect(h.hasBadge('未保存')).toBe(true);

      await h.clickButton('保存');
      expect(h.putCalls).toEqual([{ url: SCOPE_PUT_URL, payload: { pass: 'first-secret-A' } }]);

      // Before PUT A settles, revert to empty then paste a newer secret B.
      await h.changeInput('password', '');
      expect(String(h.getInput('password').props.placeholder)).toContain('已安全保存');
      await h.changeInput('password', 'second-secret-B');
      expect(h.getInput('password').props.value).toBe('second-secret-B');
      expect(h.hasBadge('未保存')).toBe(true);

      // Simulate SSE settings.changed refetch arriving while PUT A is in-flight.
      await queryClient.refetchQueries({ queryKey: ['settings'] });
      await h.settle();
      expect(h.getInput('password').props.value).toBe('second-secret-B');
      expect(h.hasBadge('未保存')).toBe(true);

      // Resolve PUT A: version collision in 0017 falsely clears dirty and wipes secret B.
      putA.resolve({ values: { pass: REDACTED } });
      await h.settle();
      expect(h.getInput('password').props.value).toBe('second-secret-B');
      expect(h.hasBadge('未保存')).toBe(true);

      // Another SSE settings.changed refetch after PUT A settles must still keep secret B.
      await queryClient.refetchQueries({ queryKey: ['settings'] });
      await h.settle();
      expect(h.getInput('password').props.value).toBe('second-secret-B');
      expect(h.hasBadge('未保存')).toBe(true);

      await h.clickButton('保存');
      expect(h.putCalls).toHaveLength(2);
      expect(h.putCalls[1]?.payload).toEqual({ pass: 'second-secret-B' });

      serverValues = { pass: REDACTED };
      putB.resolve({ values: { pass: REDACTED } });
      await h.settle();
      expect(h.hasBadge('未保存')).toBe(false);
      expect(h.getInput('password').props.value).toBe('');
      expect(String(h.getInput('password').props.placeholder)).toContain('已安全保存');
      expect(h.getButton('清除')).toBeDefined();
    } finally {
      h.unmount();
      queryClient.clear();
    }
  });

  it('never submits __REDACTED__ on unrelated saves and restores unchanged secret on ordinary blank', async () => {
    const queryClient = makeQueryClient();
    const serverValues: Dict = { pass: REDACTED, endpoint: 'https://old.example' };
    const h = createSettingsHarness({
      queryClient,
      onGet: async () => ({ scopes: [makeScope([SECRET_FIELD, TEXT_FIELD], serverValues)] }),
      onPut: async (_call, payload) => {
        if ('endpoint' in payload) serverValues.endpoint = payload.endpoint;
        return { values: { ...serverValues } };
      },
    });

    try {
      await h.settle();
      await h.changeInput('text', 'https://new.example');
      expect(h.hasBadge('未保存')).toBe(true);
      await h.clickButton('保存');

      expect(h.putCalls).toEqual([{ url: SCOPE_PUT_URL, payload: { endpoint: 'https://new.example' } }]);
      expect(Object.values(h.putCalls[0]!.payload)).not.toContain(REDACTED);
      expect(h.hasBadge('未保存')).toBe(false);

      // Typing into a stored secret then backspacing to empty must restore unchanged secret.
      await h.changeInput('password', 'temp-secret');
      expect(h.hasBadge('未保存')).toBe(true);
      await h.changeInput('password', '');
      expect(String(h.getInput('password').props.placeholder)).toContain('已安全保存');
      expect(h.getButton('清除')).toBeDefined();
      expect(h.getButton('撤销清除')).toBeUndefined();
      expect(h.hasBadge('未保存')).toBe(false);

      await h.changeInput('text', 'https://final.example');
      await h.clickButton('保存');
      expect(h.putCalls[1]?.payload).toEqual({ endpoint: 'https://final.example' });
      expect('pass' in h.putCalls[1]!.payload).toBe(false);
    } finally {
      h.unmount();
      queryClient.clear();
    }
  });

  it('blocks duplicate Save clicks while a PUT request is in-flight', async () => {
    const queryClient = makeQueryClient();
    const putGate = deferred<{ values?: Dict }>();
    const h = createSettingsHarness({
      queryClient,
      onGet: async () => ({ scopes: [makeScope([SECRET_FIELD, TEXT_FIELD], { pass: REDACTED, endpoint: 'https://a.example' })] }),
      onPut: async () => putGate.promise,
    });

    try {
      await h.settle();
      await h.changeInput('text', 'https://b.example');
      const staleSaveClick = h.getButton('保存')!.props.onClick as () => unknown;
      staleSaveClick();
      await h.settle();

      const busyBtn = h.getButton('保存中...');
      expect(busyBtn?.props.disabled).toBe(true);
      expect(busyBtn?.props['aria-busy']).toBe(true);

      // Simulate rapid double-click firing both pre-render and current handlers while in-flight.
      staleSaveClick();
      (busyBtn?.props.onClick as () => unknown)();
      await h.settle();
      expect(h.putCalls).toHaveLength(1);

      putGate.resolve({ values: { pass: REDACTED, endpoint: 'https://b.example' } });
      await h.settle();
      expect(h.getButton('保存')?.props.disabled).toBe(false);
      expect(h.hasBadge('未保存')).toBe(false);
    } finally {
      h.unmount();
      queryClient.clear();
    }
  });

  it('preserves clear intent on failure, allows undo/retry, removes fake saved UI on success, and stays unconfigured on remount', async () => {
    const queryClient = makeQueryClient();
    const remountGet = deferred<SettingsReply>();
    let serverValues: Dict = { pass: REDACTED };
    let blockRemountGet = false;

    const makeHarness = () =>
      createSettingsHarness({
        queryClient,
        onGet: async () => (blockRemountGet ? remountGet.promise : { scopes: [makeScope([SECRET_FIELD], serverValues)] }),
        onPut: async (call, payload) => {
          if (call === 1) throw new Error('disk full');
          if (call === 2) throw new Error('network down');
          serverValues = { ...serverValues, ...payload };
          return { values: { ...serverValues } };
        },
      });

    const h1 = makeHarness();
    let h2: ReturnType<typeof makeHarness> | null = null;
    try {
      await h1.settle();
      await h1.clickButton('清除');
      expect(h1.hasBadge('未保存')).toBe(true);
      expect(h1.getButton('撤销清除')).toBeDefined();
      expect(String(h1.getInput('password').props.placeholder)).toContain('已标记清除');

      // Failure #1 preserves clear intent and allows undo.
      await h1.clickButton('保存');
      expect(h1.putCalls[0]?.payload).toEqual({ pass: '' });
      expect(h1.getAlertText()).toContain('disk full');
      expect(h1.hasBadge('未保存')).toBe(true);
      expect(h1.getButton('撤销清除')).toBeDefined();
      expect(String(h1.getInput('password').props.placeholder)).toContain('已标记清除');

      await h1.clickButton('撤销清除');
      expect(h1.hasBadge('未保存')).toBe(false);
      expect(h1.getButton('清除')).toBeDefined();
      expect(h1.getButton('撤销清除')).toBeUndefined();
      expect(String(h1.getInput('password').props.placeholder)).toContain('已安全保存');

      // Failure #2 preserves clear intent for retry.
      await h1.clickButton('清除');
      await h1.clickButton('保存');
      expect(h1.putCalls[1]?.payload).toEqual({ pass: '' });
      expect(h1.getAlertText()).toContain('network down');
      expect(h1.hasBadge('未保存')).toBe(true);
      expect(h1.getButton('撤销清除')).toBeDefined();

      // Retry succeeds returning { pass: '' } -> no fake undo or fake saved state may survive.
      await h1.clickButton('保存');
      expect(h1.putCalls[2]?.payload).toEqual({ pass: '' });
      expect(h1.hasBadge('未保存')).toBe(false);
      expect(h1.getAlertText()).toBe('');
      expect(h1.getButton('撤销清除')).toBeUndefined();
      expect(h1.getButton('清除')).toBeUndefined();
      expect(String(h1.getInput('password').props.placeholder)).toBe('输入新密钥');

      // Leave & remount while background GET is still pending: React Query cache must be fresh.
      h1.unmount();
      blockRemountGet = true;
      h2 = makeHarness();
      await h2.settle();
      expect(String(h2.getInput('password').props.value)).toBe('');
      expect(String(h2.getInput('password').props.placeholder)).toBe('输入新密钥');
      expect(h2.getButton('清除')).toBeUndefined();
      expect(h2.getButton('撤销清除')).toBeUndefined();

      remountGet.resolve({ scopes: [makeScope([SECRET_FIELD], serverValues)] });
      await h2.settle();
    } finally {
      h1.unmount();
      h2?.unmount();
      remountGet.resolve({ scopes: [makeScope([SECRET_FIELD], serverValues)] });
      queryClient.clear();
    }
  });

  it('handles first-time secret save on unconfigured field and typing replacement during pending clear', async () => {
    const queryClient = makeQueryClient();
    let serverValues: Dict = {};
    const h = createSettingsHarness({
      queryClient,
      onGet: async () => ({ scopes: [makeScope([SECRET_FIELD], serverValues)] }),
      onPut: async (_call, payload) => {
        serverValues = payload.pass ? { pass: REDACTED } : { pass: '' };
        return { values: { ...serverValues } };
      },
    });

    try {
      await h.settle();
      expect(String(h.getInput('password').props.placeholder)).toBe('输入新密钥');
      expect(h.getButton('清除')).toBeUndefined();
      expect(h.getButton('撤销清除')).toBeUndefined();

      await h.changeInput('password', 'draft-only');
      await h.changeInput('password', '');
      expect(String(h.getInput('password').props.placeholder)).toBe('输入新密钥');
      expect(h.getButton('清除')).toBeUndefined();

      await h.changeInput('password', 'initial-secret');
      expect(h.hasBadge('未保存')).toBe(true);
      await h.clickButton('保存');
      expect(h.putCalls[0]?.payload).toEqual({ pass: 'initial-secret' });
      expect(h.hasBadge('未保存')).toBe(false);
      expect(String(h.getInput('password').props.value)).toBe('');
      expect(String(h.getInput('password').props.placeholder)).toContain('已安全保存');
      expect(h.getButton('清除')).toBeDefined();

      // Mark clear, then type a replacement secret directly -> save submits replacement.
      await h.clickButton('清除');
      expect(h.getButton('撤销清除')).toBeDefined();
      expect(h.hasBadge('未保存')).toBe(true);
      await h.changeInput('password', 'third');
      expect(h.getInput('password').props.value).toBe('third');
      expect(h.hasBadge('未保存')).toBe(true);
      await h.clickButton('保存');
      expect(h.putCalls[1]?.payload).toEqual({ pass: 'third' });
      expect(h.hasBadge('未保存')).toBe(false);
      expect(String(h.getInput('password').props.value)).toBe('');
      expect(String(h.getInput('password').props.placeholder)).toContain('已安全保存');
      expect(h.getButton('清除')).toBeDefined();
    } finally {
      h.unmount();
      queryClient.clear();
    }
  });
});
