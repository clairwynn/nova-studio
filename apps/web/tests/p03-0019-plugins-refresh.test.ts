import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryObserver, type QueryObserverOptions } from '@tanstack/react-query';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import type {
  PluginCategory,
  PluginDescriptor,
  PluginGroup,
  PluginGroupSummary,
} from '@stelaxis/plugin-sdk';
import { ApiError } from '../src/lib/api.js';
import * as hostDiscovery from '../src/lib/hostDiscovery.js';
import type { PluginsApiResponse } from '../src/lib/hostDiscovery.js';
import type { PluginsPageProps } from '../src/pages/PluginsPage.js';

type Dict = Record<string, unknown>;
type HookCleanup = (() => void) | undefined;
type SearchParamsInit = URLSearchParams | Record<string, string> | string;

interface VNode {
  type: unknown;
  props?: Dict;
}

interface ToastCall {
  level: string;
  title: string;
  body?: string;
}

interface SegmentedOption {
  value: string;
  label: string;
}

interface ModalSnapshot {
  open: boolean;
  title: string;
  closeDisabled: boolean;
  node: VNode;
}

interface EmptyStateSnapshot {
  title: string;
  description: string;
  action: unknown;
  text: string;
}

interface ButtonSnapshot {
  label: string;
  disabled: boolean;
  onClick?: () => unknown;
}

interface SwitchSnapshot {
  checked: boolean;
  disabled: boolean;
  onChange?: (next: boolean) => unknown;
}

interface PluginFixtureOpts {
  id: string;
  name: string;
  category: PluginCategory;
  group: PluginGroup;
  status?: 'active' | 'disabled' | 'error';
  enabled?: boolean;
  sourceType?: 'builtin' | 'user';
  description?: string;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGINS_PAGE_PATH = path.resolve(HERE, '../src/pages/PluginsPage.tsx');
const EVENT_STREAM_PATH = path.resolve(HERE, '../src/lib/eventStream.tsx');
const APP_PATH = path.resolve(HERE, '../src/App.tsx');

const transpileTsx = (filePath: string, fileName: string): string =>
  ts.transpileModule(fs.readFileSync(filePath, 'utf8'), {
    fileName,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;

const PLUGINS_PAGE_JS = transpileTsx(PLUGINS_PAGE_PATH, 'PluginsPage.tsx');
const EVENT_STREAM_JS = transpileTsx(EVENT_STREAM_PATH, 'eventStream.tsx');

const isVNode = (value: unknown): value is VNode =>
  typeof value === 'object' && value !== null && 'type' in value;

const jsxRuntime = {
  jsx: (type: unknown, props?: Dict): VNode => ({ type, props }),
  jsxs: (type: unknown, props?: Dict): VNode => ({ type, props }),
  Fragment: 'Fragment',
};

const iconProxy = new Proxy<Record<string, string>>(
  {},
  {
    get: (_target, prop) => String(prop),
  },
);

const uiStub = new Proxy<Record<string, string>>(
  {},
  {
    get: (_target, prop) => String(prop),
  },
);

const textOf = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (!isVNode(node)) return '';
  if (node.type === 'Modal') {
    if (!node.props?.open) return '';
    return `${String(node.props.title ?? '')} ${textOf(node.props.children)}`;
  }
  if (node.type === 'EmptyState') {
    return [
      String(node.props?.title ?? ''),
      String(node.props?.description ?? ''),
      textOf(node.props?.action),
    ].join(' ');
  }
  if (node.type === 'SegmentedControl') {
    const opts = Array.isArray(node.props?.options) ? (node.props.options as SegmentedOption[]) : [];
    return opts.map((o) => o.label).join(' ');
  }
  return textOf(node.props?.children);
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise<void>((r) => setImmediate(r));
};

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  });
}

function makePlugin(opts: PluginFixtureOpts): PluginDescriptor {
  const status = opts.status ?? 'active';
  const enabled = opts.enabled ?? status !== 'disabled';
  return {
    manifest: {
      id: opts.id,
      name: opts.name,
      version: '1.0.0',
      apiVersion: '2',
      category: opts.category,
      description: opts.description ?? `${opts.name}说明`,
      entry: { client: 'dist/client.mjs' },
      contributes: {
        group: opts.group,
        navItems: [],
        topbarWidget: false,
        settings: [],
      },
      permissions: [],
    },
    sourceType: opts.sourceType ?? 'user',
    sourcePath: `/fixtures/${opts.id}`,
    enabled,
    status,
    lastError: status === 'error' ? 'fixture activation error' : null,
    loadedAt: status === 'active' ? 1700000000000 : null,
  };
}

function makeGroupSummary(
  id: PluginGroup,
  plugins: readonly PluginDescriptor[],
  dependencies: PluginGroupSummary['dependencies'],
): PluginGroupSummary {
  return {
    id,
    label: id,
    order: 30,
    totalCount: plugins.length,
    activeCount: plugins.filter((p) => p.status === 'active' && p.enabled).length,
    pluginIds: plugins.map((p) => p.manifest.id),
    plugins: [...plugins],
    dependencies,
  };
}

interface HookRuntime {
  react: Dict;
  beginRender: () => void;
  endRender: () => void;
  unmount: () => void;
}

function createHookRuntime(): HookRuntime {
  const states: unknown[] = [];
  const memos: { value: unknown; deps?: unknown[] }[] = [];
  const effectDeps: (unknown[] | undefined)[] = [];
  const cleanups: HookCleanup[] = [];
  let stateIx = 0;
  let memoIx = 0;
  let effectIx = 0;
  let pendingEffects: (() => void)[] = [];

  const depsChanged = (prev?: unknown[], next?: unknown[]): boolean =>
    !prev || !next || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]));

  const useState = <T,>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
    const k = stateIx++;
    if (!(k in states)) {
      states[k] = typeof init === 'function' ? (init as () => T)() : init;
    }
    const setState = (next: T | ((prev: T) => T)): void => {
      states[k] = typeof next === 'function' ? (next as (prev: T) => T)(states[k] as T) : next;
    };
    return [states[k] as T, setState];
  };

  const useRef = <T,>(init: T): { current: T } => useState({ current: init })[0];

  const useMemo = <T,>(factory: () => T, deps?: unknown[]): T => {
    const k = memoIx++;
    const prev = memos[k];
    if (!prev || depsChanged(prev.deps, deps)) {
      memos[k] = { value: factory(), deps };
    }
    return memos[k]!.value as T;
  };

  const useCallback = <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T =>
    useMemo(() => fn, deps);

  const useEffect = (fn: () => void | (() => void), deps?: unknown[]): void => {
    const k = effectIx++;
    if (depsChanged(effectDeps[k], deps)) {
      effectDeps[k] = deps;
      pendingEffects.push(() => {
        cleanups[k]?.();
        const cleanup = fn();
        cleanups[k] = typeof cleanup === 'function' ? cleanup : undefined;
      });
    }
  };

  const createContext = <T,>(defaultValue: T) => ({
    _defaultValue: defaultValue,
    Provider: 'ContextProvider',
  });

  const useContext = <T,>(ctx: { _defaultValue: T }): T => ctx._defaultValue;

  const react: Dict = {
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
    useLayoutEffect: useEffect,
    createContext,
    useContext,
    createElement: (type: unknown, props?: Dict, ...children: unknown[]): VNode => ({
      type,
      props: { ...(props ?? {}), children: children.length === 1 ? children[0] : children },
    }),
    Fragment: 'Fragment',
  };

  return {
    react,
    beginRender: () => {
      stateIx = 0;
      memoIx = 0;
      effectIx = 0;
      pendingEffects = [];
    },
    endRender: () => {
      for (const run of pendingEffects) run();
    },
    unmount: () => {
      for (let i = 0; i < cleanups.length; i += 1) {
        cleanups[i]?.();
        cleanups[i] = undefined;
      }
    },
  };
}

interface PluginsHarnessOpts {
  initialSearch?: string;
  initialProps: PluginsPageProps;
  apiFetch?: (url: string, init?: RequestInit) => Promise<unknown>;
  pickDirectory?: () => Promise<string | null>;
}

function createPluginsHarness(opts: PluginsHarnessOpts) {
  const runtime = createHookRuntime();
  let search = opts.initialSearch ?? '';
  let currentProps: PluginsPageProps = { ...opts.initialProps };
  const toasts: ToastCall[] = [];
  const apiCalls: { url: string; init?: RequestInit }[] = [];

  const setSearchParams = (next: SearchParamsInit): void => {
    const params = next instanceof URLSearchParams ? next : new URLSearchParams(next);
    const qs = params.toString();
    search = qs ? `?${qs}` : '';
  };

  const deps: Dict = {
    react: runtime.react,
    'react/jsx-runtime': jsxRuntime,
    'react-router-dom': {
      useSearchParams: () => [new URLSearchParams(search), setSearchParams] as const,
    },
    'lucide-react': iconProxy,
    '@stelaxis/ui': uiStub,
    '../lib/api.js': {
      ApiError,
      apiFetch: async (url: string, init?: RequestInit) => {
        apiCalls.push({ url, init });
        if (!opts.apiFetch) throw new Error(`unexpected apiFetch: ${url}`);
        return opts.apiFetch(url, init);
      },
    },
    '../lib/desktopBridge.js': {
      pickDirectory: opts.pickDirectory ?? (async () => null),
    },
    '../lib/hostDiscovery.js': hostDiscovery,
    '../lib/toast.js': {
      useToast: () => ({
        toast: (level: string, title: string, body?: string) => {
          toasts.push({ level, title, body });
        },
      }),
    },
  };

  const mod: { PluginsPage?: (props: PluginsPageProps) => VNode } = {};
  (new Function('exports', 'require', PLUGINS_PAGE_JS) as (
    e: Dict,
    r: (id: string) => unknown,
  ) => void)(mod, (id) => {
    if (!Object.hasOwn(deps, id)) {
      throw new Error(`Unexpected PluginsPage dependency: ${id}`);
    }
    return deps[id];
  });

  const render = (nextProps?: Partial<PluginsPageProps>) => {
    if (nextProps) {
      currentProps = { ...currentProps, ...nextProps };
    }
    runtime.beginRender();
    const tree = mod.PluginsPage!(currentProps);
    runtime.endRender();

    const buttons: ButtonSnapshot[] = [];
    const switches: SwitchSnapshot[] = [];
    const modals: ModalSnapshot[] = [];
    let emptyState: EmptyStateSnapshot | null = null;
    let segmented: { value: string; options: SegmentedOption[]; onChange?: (v: string) => void } | null = null;

    const walk = (n: unknown): void => {
      if (Array.isArray(n)) {
        n.forEach(walk);
        return;
      }
      if (!isVNode(n)) return;
      if (n.type === 'Modal') {
        const open = Boolean(n.props?.open);
        modals.push({
          open,
          title: String(n.props?.title ?? ''),
          closeDisabled: Boolean(n.props?.closeDisabled),
          node: n,
        });
        if (open) walk(n.props?.children);
        return;
      }
      if (n.type === 'EmptyState') {
        emptyState = {
          title: String(n.props?.title ?? ''),
          description: String(n.props?.description ?? ''),
          action: n.props?.action,
          text: textOf(n),
        };
        walk(n.props?.action);
        return;
      }
      if (n.type === 'SegmentedControl') {
        segmented = {
          value: String(n.props?.value ?? ''),
          options: Array.isArray(n.props?.options) ? (n.props.options as SegmentedOption[]) : [],
          onChange: n.props?.onChange as ((v: string) => void) | undefined,
        };
        return;
      }
      if (n.type === 'Button' || n.type === 'button') {
        buttons.push({
          label: textOf(n.props?.children).trim(),
          disabled: Boolean(n.props?.disabled),
          onClick: n.props?.onClick as (() => unknown) | undefined,
        });
      }
      if (n.type === 'Switch') {
        switches.push({
          checked: Boolean(n.props?.checked),
          disabled: Boolean(n.props?.disabled),
          onChange: n.props?.onChange as ((next: boolean) => unknown) | undefined,
        });
      }
      walk(n.props?.children);
    };

    walk(tree);

    const clickButton = (label: string): unknown => {
      const found = buttons.find((b) => b.label === label);
      expect(found, `missing button "${label}"`).toBeDefined();
      return found!.onClick?.();
    };

    return {
      fullText: textOf(tree),
      search,
      groupParam: new URLSearchParams(search).get('group'),
      buttons,
      switches,
      modals,
      emptyState,
      segmented,
      clickButton,
    };
  };

  return {
    render,
    unmount: () => runtime.unmount(),
    toasts,
    apiCalls,
    getSearch: () => search,
  };
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  onerror: (() => void) | null = null;
  closed = false;
  private listeners = new Map<string, ((ev: { data?: string }) => void)[]>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, handler: (ev: { data?: string }) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  emit(type: string, data?: string): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn({ data });
    }
  }

  close(): void {
    this.closed = true;
  }
}

function mountEventStreamHarness(qc: QueryClient) {
  const runtime = createHookRuntime();
  const deps: Dict = {
    react: runtime.react,
    'react/jsx-runtime': jsxRuntime,
    '@tanstack/react-query': {
      useQueryClient: () => qc,
    },
    './desktopBridge.js': {
      getApiBase: () => '',
      sendDesktopNotification: () => {},
    },
    './toast.js': {
      useToast: () => ({ toast: () => {} }),
    },
  };

  const mod: { EventStreamProvider?: (props: { children: unknown }) => VNode } = {};
  (new Function('exports', 'require', EVENT_STREAM_JS) as (
    e: Dict,
    r: (id: string) => unknown,
  ) => void)(mod, (id) => {
    if (!Object.hasOwn(deps, id)) {
      throw new Error(`Unexpected EventStreamProvider dependency: ${id}`);
    }
    return deps[id];
  });

  runtime.beginRender();
  mod.EventStreamProvider!({ children: null });
  runtime.endRender();

  return {
    unmount: () => runtime.unmount(),
  };
}

function findJsxOpenings(sf: ts.SourceFile, tagName: string): ts.JsxOpeningLikeElement[] {
  const out: ts.JsxOpeningLikeElement[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      node.tagName.getText(sf) === tagName
    ) {
      out.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function getJsxAttrText(opening: ts.JsxOpeningLikeElement, sf: ts.SourceFile, name: string): string | undefined {
  const attr = opening.attributes.properties.find(
    (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === name,
  );
  return attr?.getText(sf);
}

describe('0019 Defect 3: PluginsPage non-empty cache refresh failure', () => {
  it('shows 加载失败, error message, and 重试 instead of stale cached cards when pluginsError is set', () => {
    const testUtil = makePlugin({
      id: 'test.util',
      name: 'TestUtility',
      category: 'utility',
      group: 'system',
      status: 'disabled',
      enabled: false,
    });
    const trainLab = makePlugin({
      id: 'acme.train-lab',
      name: 'TrainLab',
      category: 'workload',
      group: 'training',
    });
    const freshUtil = makePlugin({
      id: 'acme.fresh-util',
      name: 'FreshUtility',
      category: 'utility',
      group: 'system',
    });
    const onRefresh = vi.fn();

    const h = createPluginsHarness({
      initialProps: {
        plugins: [testUtil, trainLab],
        pluginsLoading: false,
        pluginsError: null,
        onRefresh,
      },
    });
    try {
      const initial = h.render();
      expect(initial.fullText).toContain('TestUtility');
      expect(initial.fullText).toContain('TrainLab');
      expect(initial.fullText).not.toContain('加载失败');

      const failed = h.render({ pluginsError: 'offline' });
      expect(failed.emptyState).not.toBeNull();
      expect(failed.emptyState!.title).toBe('加载失败');
      expect(failed.emptyState!.description).toBe('offline');
      expect(failed.fullText).toContain('加载失败');
      expect(failed.fullText).toContain('offline');
      expect(failed.fullText).toContain('重试');
      expect(failed.fullText).not.toContain('TestUtility');
      expect(failed.fullText).not.toContain('TrainLab');
      expect(failed.switches).toHaveLength(0);

      failed.clickButton('重试');
      expect(onRefresh).toHaveBeenCalledTimes(1);

      const recovered = h.render({ plugins: [freshUtil], pluginsError: null });
      expect(recovered.fullText).toContain('FreshUtility');
      expect(recovered.fullText).not.toContain('TestUtility');
      expect(recovered.fullText).not.toContain('加载失败');
      expect(recovered.buttons.some((b) => b.label === '重试')).toBe(false);
    } finally {
      h.unmount();
    }
  });

  it('hides stale group dependency bar during failure and preserves ?group=training across retry and recovery', () => {
    const testUtil = makePlugin({
      id: 'test.util',
      name: 'TestUtility',
      category: 'utility',
      group: 'system',
      status: 'disabled',
      enabled: false,
    });
    const trainLab = makePlugin({
      id: 'acme.train-lab',
      name: 'TrainLab',
      category: 'workload',
      group: 'training',
    });
    const trainLabFresh = makePlugin({
      id: 'acme.train-lab-v2',
      name: 'TrainLabV2',
      category: 'workload',
      group: 'training',
    });
    const computeA = makePlugin({
      id: 'acme.compute-a',
      name: 'ComputeA',
      category: 'compute-provider',
      group: 'compute',
    });
    const cachedGroups = [
      makeGroupSummary('training', [trainLab], [
        { group: 'compute', optional: false, satisfied: true, activeProviders: ['acme.compute-a'] },
      ]),
    ];
    const freshGroups = [
      makeGroupSummary('training', [trainLabFresh], [
        {
          group: 'compute',
          optional: false,
          satisfied: true,
          activeProviders: ['acme.compute-a', 'acme.compute-b'],
        },
      ]),
    ];
    const onRefresh = vi.fn();

    const h = createPluginsHarness({
      initialSearch: '?group=training',
      initialProps: {
        plugins: [testUtil, trainLab, computeA],
        groups: cachedGroups,
        pluginsLoading: false,
        pluginsError: null,
        onRefresh,
      },
    });
    try {
      const initial = h.render();
      expect(initial.groupParam).toBe('training');
      expect(initial.segmented?.value).toBe('training');
      expect(initial.fullText).toContain('TrainLab');
      expect(initial.fullText).toContain('分组依赖');
      expect(initial.fullText).toContain('算力 1 就绪');

      const failed = h.render({ pluginsError: 'offline' });
      expect(failed.fullText).toContain('加载失败');
      expect(failed.fullText).toContain('offline');
      expect(failed.fullText).toContain('重试');
      expect(failed.fullText).not.toContain('TrainLab');
      expect(failed.fullText).not.toContain('TestUtility');
      expect(failed.fullText).not.toContain('分组依赖');
      expect(failed.fullText).not.toContain('可选依赖');
      expect(failed.fullText).not.toContain('算力 1 就绪');
      expect(failed.groupParam).toBe('training');
      expect(failed.segmented?.value).toBe('training');

      failed.clickButton('重试');
      expect(onRefresh).toHaveBeenCalledTimes(1);

      const recovered = h.render({
        plugins: [testUtil, trainLabFresh, computeA],
        groups: freshGroups,
        pluginsError: null,
      });
      expect(recovered.groupParam).toBe('training');
      expect(recovered.segmented?.value).toBe('training');
      expect(recovered.fullText).toContain('TrainLabV2');
      expect(recovered.fullText).not.toContain('TrainLab说明');
      expect(recovered.fullText).not.toContain('TrainLabv1');
      expect(recovered.fullText).not.toContain('TestUtility');
      expect(recovered.fullText).toContain('分组依赖');
      expect(recovered.fullText).toContain('算力 2 就绪');
      expect(recovered.fullText).not.toContain('加载失败');
    } finally {
      h.unmount();
    }
  });

  it('preserves ?group=system filter and option visibility through refresh failure and recovery', () => {
    const testUtil = makePlugin({
      id: 'test.util',
      name: 'TestUtility',
      category: 'utility',
      group: 'system',
    });
    const freshSys = makePlugin({
      id: 'acme.sys-diag',
      name: 'FreshSystem',
      category: 'utility',
      group: 'system',
    });
    const trainLab = makePlugin({
      id: 'acme.train-lab',
      name: 'TrainLab',
      category: 'workload',
      group: 'training',
    });
    const onRefresh = vi.fn();

    const h = createPluginsHarness({
      initialSearch: '?group=system',
      initialProps: {
        plugins: [testUtil, trainLab],
        pluginsLoading: false,
        pluginsError: null,
        onRefresh,
      },
    });
    try {
      const failed = h.render({ pluginsError: 'offline' });
      expect(failed.groupParam).toBe('system');
      expect(failed.segmented?.value).toBe('system');
      expect(failed.segmented?.options.some((o) => o.value === 'system')).toBe(true);
      expect(failed.fullText).toContain('加载失败');
      expect(failed.fullText).not.toContain('TestUtility');

      failed.clickButton('重试');
      expect(onRefresh).toHaveBeenCalledTimes(1);

      const recovered = h.render({ plugins: [freshSys, trainLab], pluginsError: null });
      expect(recovered.groupParam).toBe('system');
      expect(recovered.segmented?.value).toBe('system');
      expect(recovered.fullText).toContain('FreshSystem');
      expect(recovered.fullText).not.toContain('TrainLab');
      expect(recovered.fullText).not.toContain('加载失败');
    } finally {
      h.unmount();
    }
  });

  it('shows 加载失败 instead of 暂无训练插件 when cache is non-empty but active filtered group is empty', () => {
    const testUtil = makePlugin({
      id: 'test.util',
      name: 'TestUtility',
      category: 'utility',
      group: 'system',
    });
    const onRefresh = vi.fn();

    const h = createPluginsHarness({
      initialSearch: '?group=training',
      initialProps: {
        plugins: [testUtil],
        pluginsLoading: false,
        pluginsError: null,
        onRefresh,
      },
    });
    try {
      const normalFilteredEmpty = h.render();
      expect(normalFilteredEmpty.fullText).toContain('暂无训练插件');
      expect(normalFilteredEmpty.fullText).toContain('查看全部');

      const failed = h.render({ pluginsError: '503' });
      expect(failed.emptyState).not.toBeNull();
      expect(failed.emptyState!.title).toBe('加载失败');
      expect(failed.emptyState!.description).toBe('503');
      expect(failed.fullText).toContain('重试');
      expect(failed.fullText).not.toContain('暂无训练插件');
      expect(failed.fullText).not.toContain('查看全部');
      expect(failed.groupParam).toBe('training');
      expect(failed.segmented?.value).toBe('training');

      failed.clickButton('重试');
      expect(onRefresh).toHaveBeenCalledTimes(1);

      const recovered = h.render({ pluginsError: null });
      expect(recovered.fullText).toContain('暂无训练插件');
      expect(recovered.fullText).toContain('查看全部');
      expect(recovered.fullText).not.toContain('加载失败');
      expect(recovered.buttons.some((b) => b.label === '重试')).toBe(false);
      expect(recovered.groupParam).toBe('training');
      expect(recovered.segmented?.value).toBe('training');
    } finally {
      h.unmount();
    }
  });

  it('handles first-load failure, normal empty collection, and initial loading distinctly', () => {
    const onRefresh = vi.fn();

    const hFail = createPluginsHarness({
      initialProps: {
        plugins: [],
        pluginsLoading: false,
        pluginsError: 'offline',
        onRefresh,
      },
    });
    try {
      const failView = hFail.render();
      expect(failView.emptyState?.title).toBe('加载失败');
      expect(failView.emptyState?.description).toBe('offline');
      expect(failView.fullText).toContain('重试');
      expect(failView.fullText).not.toContain('暂无插件');
      failView.clickButton('重试');
      expect(onRefresh).toHaveBeenCalledTimes(1);
    } finally {
      hFail.unmount();
    }

    const hEmpty = createPluginsHarness({
      initialProps: {
        plugins: [],
        pluginsLoading: false,
        pluginsError: null,
        onRefresh,
      },
    });
    try {
      const emptyView = hEmpty.render();
      expect(emptyView.emptyState?.title).toBe('暂无插件');
      const actionText = textOf(emptyView.emptyState?.action);
      expect(actionText).toContain('扫描');
      expect(actionText).toContain('从目录安装');
      expect(actionText).toContain('导入 .zip');
      expect(emptyView.fullText).not.toContain('加载失败');
      expect(emptyView.fullText).not.toContain('加载中...');
    } finally {
      hEmpty.unmount();
    }

    const hLoad = createPluginsHarness({
      initialProps: {
        plugins: [],
        pluginsLoading: true,
        pluginsError: null,
        onRefresh,
      },
    });
    try {
      const loadView = hLoad.render();
      expect(loadView.fullText).toContain('加载中...');
      expect(loadView.fullText).not.toContain('暂无插件');
      expect(loadView.fullText).not.toContain('加载失败');
      expect(loadView.buttons.some((b) => b.label === '重试')).toBe(false);
    } finally {
      hLoad.unmount();
    }
  });
});

describe('0019 Defect 3: SSE plugin.changed invalidation, App wiring, and 409 guard', () => {
  it('propagates plugin.changed refetch 503 with cached React Query data into PluginsPage failure UI and recovers via 重试', async () => {
    const prevEventSource = globalThis.EventSource;
    FakeEventSource.instances = [];
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    const intervalKey = ('set' + 'Interval') as 'setInterval';
    const intervalSpy = vi.spyOn(globalThis, intervalKey);

    const qc = makeQueryClient();
    const testUtil = makePlugin({
      id: 'test.util',
      name: 'TestUtility',
      category: 'utility',
      group: 'system',
      status: 'disabled',
      enabled: false,
    });
    const trainLab = makePlugin({
      id: 'acme.train-lab',
      name: 'TrainLab',
      category: 'workload',
      group: 'training',
    });
    const freshTrain = makePlugin({
      id: 'acme.train-fresh',
      name: 'TrainFresh',
      category: 'workload',
      group: 'training',
    });
    const cachedGroups = [
      makeGroupSummary('training', [trainLab], [
        { group: 'compute', optional: false, satisfied: true, activeProviders: ['acme.compute-a'] },
      ]),
    ];
    const freshGroups = [
      makeGroupSummary('training', [freshTrain], [
        { group: 'compute', optional: false, satisfied: true, activeProviders: ['acme.compute-a'] },
      ]),
    ];

    let shouldFail = false;
    let pluginsCalls = 0;
    let responsePlugins = [testUtil, trainLab];
    let responseGroups = cachedGroups;

    const queryOptions: QueryObserverOptions<PluginsApiResponse, Error> = {
      queryKey: ['plugins'],
      queryFn: async () => {
        pluginsCalls += 1;
        if (shouldFail) throw new ApiError('offline', 503);
        return { plugins: responsePlugins, groups: responseGroups };
      },
    };
    const obs = new QueryObserver(qc, qc.defaultQueryOptions(queryOptions));
    const unsub = obs.subscribe(() => {});
    const stream = mountEventStreamHarness(qc);

    const readProps = (): PluginsPageProps => {
      const state = obs.getCurrentResult();
      return {
        plugins: state.data?.plugins ?? [],
        groups: state.data?.groups,
        pluginsLoading: state.isPending && !state.data,
        pluginsError: state.isError
          ? (state.error instanceof Error && state.error.message) || '无法读取插件列表'
          : null,
        onRefresh: () => {
          void obs.refetch();
        },
      };
    };

    const h = createPluginsHarness({
      initialSearch: '?group=training',
      initialProps: readProps(),
    });

    try {
      await flush();
      expect(pluginsCalls).toBe(1);
      expect(FakeEventSource.instances).toHaveLength(1);
      expect(FakeEventSource.instances[0]!.url).toBe('/api/core/events');
      expect(intervalSpy).not.toHaveBeenCalled();

      const es = FakeEventSource.instances[0]!;
      es.emit('connected', JSON.stringify({ ts: Date.now() }));
      await flush();
      // Refresh once after subscribing to cover transitions between bootstrap and connection.
      expect(pluginsCalls).toBe(2);

      const loaded = h.render(readProps());
      expect(loaded.fullText).toContain('TrainLab');
      expect(loaded.fullText).toContain('算力 1 就绪');

      qc.setQueryData(['capabilities'], { ok: true });
      qc.setQueryData(['settings'], { scopes: [] });
      await qc.invalidateQueries({ queryKey: ['capabilities'] });
      await qc.invalidateQueries({ queryKey: ['settings'] });
      qc.setQueryData(['capabilities'], { ok: true });
      qc.setQueryData(['settings'], { scopes: [] });

      shouldFail = true;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const snapshot = JSON.stringify({ type: 'plugin.changed', plugins: responsePlugins, revision: 1 });
        es.emit('stelaxis', snapshot);
        es.emit('stelaxis', snapshot);
        expect(pluginsCalls).toBe(2);
        await vi.advanceTimersByTimeAsync(100);
      } finally {
        vi.useRealTimers();
      }
      await flush();

      expect(pluginsCalls).toBe(3);
      expect(FakeEventSource.instances).toHaveLength(1);
      expect(qc.getQueryState(['plugins'])?.status).toBe('error');
      expect(qc.getQueryState(['plugins'])?.data).toBeDefined();
      expect(qc.getQueryState(['capabilities'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['settings'])?.isInvalidated).toBe(true);

      const staleProps = readProps();
      expect(staleProps.plugins.length).toBe(2);
      expect(staleProps.pluginsError).toBe('offline');

      const failed = h.render(staleProps);
      expect(failed.fullText).toContain('加载失败');
      expect(failed.fullText).toContain('offline');
      expect(failed.fullText).toContain('重试');
      expect(failed.fullText).not.toContain('TrainLab');
      expect(failed.fullText).not.toContain('TestUtility');
      expect(failed.fullText).not.toContain('分组依赖');
      expect(failed.fullText).not.toContain('算力 1 就绪');
      expect(failed.groupParam).toBe('training');

      shouldFail = false;
      responsePlugins = [testUtil, freshTrain];
      responseGroups = freshGroups;
      failed.clickButton('重试');
      await flush();

      expect(pluginsCalls).toBe(4);
      expect(FakeEventSource.instances).toHaveLength(1);
      const recovered = h.render(readProps());
      expect(recovered.groupParam).toBe('training');
      expect(recovered.segmented?.value).toBe('training');
      expect(recovered.fullText).toContain('TrainFresh');
      expect(recovered.fullText).toContain('算力 1 就绪');
      expect(recovered.fullText).not.toContain('加载失败');
      expect(intervalSpy).not.toHaveBeenCalled();
    } finally {
      unsub();
      obs.destroy();
      stream.unmount();
      h.unmount();
      qc.clear();
      intervalSpy.mockRestore();
      globalThis.EventSource = prevEventSource;
    }
  });

  it('keeps App.tsx wiring pluginsLoading/pluginsError/onRefresh and zero polling timers', () => {
    const appSource = fs.readFileSync(APP_PATH, 'utf8');
    const pluginsSource = fs.readFileSync(PLUGINS_PAGE_PATH, 'utf8');
    const streamSource = fs.readFileSync(EVENT_STREAM_PATH, 'utf8');
    const pollPattern = new RegExp('\\bset' + 'Interval\\s*\\(');
    expect(pollPattern.test(appSource)).toBe(false);
    expect(pollPattern.test(pluginsSource)).toBe(false);
    expect(pollPattern.test(streamSource)).toBe(false);

    const sf = ts.createSourceFile(APP_PATH, appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const openings = findJsxOpenings(sf, 'PluginsPage');
    expect(openings).toHaveLength(1);
    expect(getJsxAttrText(openings[0]!, sf, 'pluginsLoading')).toContain('pluginsLoading');
    expect(getJsxAttrText(openings[0]!, sf, 'pluginsError')).toContain('pluginsError');
    expect(getJsxAttrText(openings[0]!, sf, 'onRefresh')).toContain('retry');
    expect(appSource).toContain('const pluginsError = q.isError ?');
  });

  it('preserves 409 PLUGIN_IN_USE force-confirm flow when pluginsError is null', async () => {
    const worker = makePlugin({
      id: 'acme.worker',
      name: 'SampleWorker',
      category: 'workload',
      group: 'training',
      status: 'active',
      enabled: true,
    });
    const disabledWorker: PluginDescriptor = { ...worker, enabled: false, status: 'disabled' };
    const onRefresh = vi.fn();

    const h = createPluginsHarness({
      initialProps: {
        plugins: [worker],
        pluginsLoading: false,
        pluginsError: null,
        onRefresh,
      },
      apiFetch: async (url, init) => {
        if (url === '/api/core/plugins/acme.worker/disable' && init?.body === '{"force":true}') {
          return { plugin: disabledWorker };
        }
        if (url === '/api/core/plugins/acme.worker/disable') {
          throw new ApiError('插件正在使用', 409, 'PLUGIN_IN_USE', {
            activeRuns: [{ id: 'run-1', title: '训练任务 Alpha', status: 'running' }],
          });
        }
        throw new Error(`unexpected apiFetch: ${url}`);
      },
    });

    try {
      const initial = h.render();
      expect(initial.switches).toHaveLength(1);
      expect(initial.modals.every((m) => !m.open)).toBe(true);

      await initial.switches[0]!.onChange?.(false);
      await flush();

      const modalOpen = h.render();
      const forceModal = modalOpen.modals.find((m) => m.title === '确认强制停用？');
      expect(forceModal?.open).toBe(true);
      expect(forceModal?.closeDisabled).toBe(false);
      expect(modalOpen.fullText).toContain('1 个活跃任务占用 acme.worker，强制将中断');
      expect(modalOpen.fullText).toContain('训练任务 Alpha');

      await modalOpen.clickButton('仍要强制停用');
      await flush();

      const closed = h.render();
      expect(closed.modals.every((m) => !m.open)).toBe(true);
      expect(h.apiCalls).toHaveLength(2);
      expect(h.apiCalls[0]!.url).toBe('/api/core/plugins/acme.worker/disable');
      expect(h.apiCalls[0]!.init?.body).toBe('{}');
      expect(h.apiCalls[1]!.url).toBe('/api/core/plugins/acme.worker/disable');
      expect(h.apiCalls[1]!.init?.body).toBe('{"force":true}');
      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(h.toasts.some((t) => t.level === 'success' && t.title === '已停用')).toBe(true);
    } finally {
      h.unmount();
    }
  });
});
