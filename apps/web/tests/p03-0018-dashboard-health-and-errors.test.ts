import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
  type QueryObserverOptions,
} from '@tanstack/react-query';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import type { PluginDescriptor, RunRecord } from '@stelaxis/plugin-sdk';
import * as hostDiscovery from '../src/lib/hostDiscovery.js';
import type { DashboardPageProps } from '../src/pages/DashboardPage.js';
import { PluginsPage, type PluginsPageProps } from '../src/pages/PluginsPage.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_PATH = path.resolve(HERE, '../src/pages/DashboardPage.tsx');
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

const DASHBOARD_JS = transpileTsx(DASHBOARD_PATH, 'DashboardPage.tsx');
const EVENT_STREAM_JS = transpileTsx(EVENT_STREAM_PATH, 'eventStream.tsx');

type ExtendedDashboardProps = DashboardPageProps & {
  pluginsLoading?: boolean;
  pluginsError?: string | null;
  onRetryPlugins?: () => void;
};

type ExtendedPluginsProps = PluginsPageProps & {
  pluginsLoading?: boolean;
  pluginsError?: string | null;
};

interface VNode {
  type: unknown;
  props?: Record<string, unknown>;
}

interface MetricSnapshot {
  label: string;
  value: unknown;
  hint: string;
  dot: string;
}

const isVNode = (v: unknown): v is VNode => typeof v === 'object' && v !== null && 'type' in v;

const textOf = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (!isVNode(node)) return '';
  return textOf(node.props?.children);
};

const metricText = (m: MetricSnapshot): string => `${String(m.value ?? '')} ${m.hint}`;

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

function makeRun(id: string, status: RunRecord['status'] = 'completed'): RunRecord {
  return {
    id,
    pluginId: 'acme.sample-workload',
    kind: 'train',
    title: `任务-${id}`,
    status,
    providerId: 'acme.sample-compute',
    session: null,
    logOffset: 0,
    config: {},
    metrics: { message: status },
    autoStop: true,
    startedAt: 1700000000000,
    updatedAt: 1700000001000,
    finishedAt: status === 'completed' ? 1700000002000 : null,
  };
}

function makeCompletedRuns(count: number): RunRecord[] {
  return Array.from({ length: count }, (_, idx) => makeRun(`done-${idx + 1}`, 'completed'));
}

function makeHealthResponse(runsActive: number) {
  return {
    ok: true,
    name: 'Stelaxis',
    version: '2.0.0',
    uptimeSec: 120,
    pluginsTotal: 0,
    pluginsActive: 0,
    runsActive,
  };
}

function makeHealthyCapabilities() {
  return {
    computeProviders: [{ id: 'acme.gpu-pool', displayName: '测试算力' }],
    trainingEngines: [{ id: 'acme.engine-a', displayName: '测试引擎' }],
    storageProviders: [{ id: 'acme.store-a', displayName: '测试存储' }],
    workflowPorts: [{ id: 'acme.flow-a' }],
    hasStorageProvider: true,
    hasWorkflowPort: true,
  };
}

function makeCustomPlugin(): PluginDescriptor {
  return {
    manifest: {
      id: 'acme.alpha-train',
      name: '示例炼丹',
      version: '1.0.0',
      apiVersion: '2',
      category: 'workload',
      description: '示例工作负载插件',
      entry: { client: 'dist/client.mjs' },
      contributes: {
        group: 'training',
        navItems: [
          {
            id: 'main',
            label: '示例炼丹',
            path: '/p/acme.alpha-train',
            icon: 'Puzzle',
            order: 10,
            section: 'workspace',
          },
        ],
        topbarWidget: false,
        settings: [],
      },
      permissions: [],
    },
    sourceType: 'builtin',
    sourcePath: '/fixtures/acme.alpha-train',
    enabled: true,
    status: 'active',
    lastError: null,
    loadedAt: 1700000000000,
  };
}

interface HookRuntime {
  react: Record<string, unknown>;
  beginRender: () => void;
  endRender: () => void;
  unmount: () => void;
  getRenderCount: () => number;
}

function createHookRuntime(): HookRuntime {
  const states: unknown[] = [];
  const memos: { value: unknown; deps?: unknown[] }[] = [];
  const effectDeps: (unknown[] | undefined)[] = [];
  const cleanups: ((() => void) | undefined)[] = [];
  let stateIx = 0;
  let memoIx = 0;
  let effectIx = 0;
  let renderCount = 0;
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

  const react = {
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
    useLayoutEffect: useEffect,
    createContext,
    useContext,
    createElement: (type: unknown, props?: Record<string, unknown>, ...children: unknown[]): VNode => ({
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
      renderCount += 1;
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
    getRenderCount: () => renderCount,
  };
}

interface DashboardHarnessOpts {
  qc?: QueryClient;
  apiFetch: (url: string) => Promise<unknown>;
  initialProps?: Partial<ExtendedDashboardProps>;
}

const iconProxy = new Proxy<Record<string, string>>(
  {},
  {
    get: (_target, prop) => String(prop),
  },
);

const jsxRuntime = {
  jsx: (type: unknown, props?: Record<string, unknown>): VNode => ({ type, props }),
  jsxs: (type: unknown, props?: Record<string, unknown>): VNode => ({ type, props }),
  Fragment: 'Fragment',
};

function createDashboardHarness(opts: DashboardHarnessOpts) {
  const qc = opts.qc ?? makeQueryClient();
  const runtime = createHookRuntime();
  const navigatedTo: string[] = [];
  let currentProps: ExtendedDashboardProps = {
    plugins: [],
    ...opts.initialProps,
  };

  const useQueryHook = (options: QueryObserverOptions<unknown, Error>) => {
    const obsRef = (runtime.react.useRef as <T>(v: T) => { current: T })(
      null as QueryObserver<unknown, Error> | null,
    );
    const defaulted = qc.defaultQueryOptions(options);
    if (!obsRef.current) {
      obsRef.current = new QueryObserver(qc, defaulted);
    }
    const obs = obsRef.current;
    const [, setTick] = (
      runtime.react.useState as <T>(init: T) => [T, (next: (prev: T) => T) => void]
    )(0);
    (runtime.react.useEffect as (fn: () => void | (() => void), deps?: unknown[]) => void)(() => {
      obs.setOptions(defaulted, { listeners: false });
      const unsub = obs.subscribe(() => {
        setTick((n) => n + 1);
      });
      return () => {
        unsub();
      };
    }, [obs, JSON.stringify(defaulted.queryKey), Boolean(defaulted.enabled)]);
    return obs.getOptimisticResult(defaulted);
  };

  const uiStub = new Proxy<Record<string, string>>(
    {},
    {
      get: (_target, prop) => String(prop),
    },
  );

  const deps: Record<string, unknown> = {
    react: runtime.react,
    'react/jsx-runtime': jsxRuntime,
    'react-router-dom': {
      useNavigate: () => (target: string) => {
        navigatedTo.push(target);
      },
    },
    '@tanstack/react-query': {
      useQuery: useQueryHook,
      useQueryClient: () => qc,
    },
    'lucide-react': iconProxy,
    '@stelaxis/ui': uiStub,
    '../components/LegacyHistory.js': { LegacyHistory: () => null },
    '../lib/api.js': {
      apiFetch: (url: string) => opts.apiFetch(url),
    },
    '../lib/hostDiscovery.js': hostDiscovery,
  };

  const mod: { DashboardPage?: (props: ExtendedDashboardProps) => VNode } = {};
  (new Function('exports', 'require', DASHBOARD_JS) as (
    e: Record<string, unknown>,
    r: (id: string) => unknown,
  ) => void)(mod, (id) => {
    if (!Object.hasOwn(deps, id)) {
      throw new Error(`Unexpected DashboardPage dependency: ${id}`);
    }
    return deps[id];
  });

  const render = (nextProps?: Partial<ExtendedDashboardProps>) => {
    if (nextProps) {
      currentProps = { ...currentProps, ...nextProps };
    }
    runtime.beginRender();
    const tree = mod.DashboardPage!(currentProps);
    runtime.endRender();

    const metrics: MetricSnapshot[] = [];
    const buttons: { label: string; node: VNode; onClick?: () => unknown }[] = [];
    const cards: { text: string; node: VNode }[] = [];
    let mainTrackSection: VNode | null = null;

    const walk = (n: unknown): void => {
      if (Array.isArray(n)) {
        n.forEach(walk);
        return;
      }
      if (!isVNode(n)) return;
      if (n.type === 'MetricCard') {
        metrics.push({
          label: String(n.props?.label ?? ''),
          value: n.props?.value,
          hint: String(n.props?.hint ?? ''),
          dot: String(n.props?.dot ?? ''),
        });
      }
      if (n.type === 'Button' || n.type === 'button') {
        buttons.push({
          label: textOf(n.props?.children).trim(),
          node: n,
          onClick: n.props?.onClick as (() => unknown) | undefined,
        });
      }
      if (n.type === 'Card') {
        cards.push({ text: textOf(n), node: n });
      }
      if (n.type === 'section' && n.props?.['aria-label'] === '主线入口') {
        mainTrackSection = n;
      }
      walk(n.props?.children);
    };

    walk(tree);

    const getMetric = (label: string): MetricSnapshot => {
      const found = metrics.find((m) => m.label === label);
      expect(found, `missing MetricCard "${label}"`).toBeDefined();
      return found!;
    };

    const getTrackCardText = (title: '训练' | 'ComfyUI'): string => {
      const found = cards.find((c) => c.text.includes(title));
      expect(found, `missing main track card "${title}"`).toBeDefined();
      return found!.text;
    };

    const getCapPillText = (label: '算力' | '缓存' | '队列'): string => {
      const sectionBtns: { label: string }[] = [];
      const collectBtns = (n: unknown): void => {
        if (Array.isArray(n)) {
          n.forEach(collectBtns);
          return;
        }
        if (!isVNode(n)) return;
        if (n.type === 'button') {
          sectionBtns.push({ label: textOf(n.props?.children).trim() });
        }
        collectBtns(n.props?.children);
      };
      collectBtns(mainTrackSection);
      const found = sectionBtns.find((b) => b.label.includes(label));
      expect(found, `missing capability pill "${label}"`).toBeDefined();
      return found!.label;
    };

    const clickButton = (textPart: string): void => {
      const found = buttons.find((b) => b.label.includes(textPart));
      expect(found, `missing button matching "${textPart}"`).toBeDefined();
      found!.onClick?.();
    };

    return {
      tree,
      fullText: textOf(tree),
      metrics,
      buttons,
      navigatedTo,
      getMetric,
      getTrackCardText,
      getCapPillText,
      clickButton,
    };
  };

  return {
    qc,
    render,
    unmount: () => runtime.unmount(),
    navigatedTo,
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
  const deps: Record<string, unknown> = {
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
    e: Record<string, unknown>,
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

function renderPluginsSsr(props: ExtendedPluginsProps): string {
  const qc = makeQueryClient();
  const PluginsComp = PluginsPage as React.ComponentType<ExtendedPluginsProps>;
  return renderToStaticMarkup(
    React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/plugins'] },
        React.createElement(PluginsComp, props),
      ),
    ),
  );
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

function getJsxAttrNames(opening: ts.JsxOpeningLikeElement, sf: ts.SourceFile): string[] {
  return opening.attributes.properties
    .filter((p): p is ts.JsxAttribute => ts.isJsxAttribute(p))
    .map((p) => p.name.getText(sf));
}

describe('DashboardPage global active runs via /api/core/health', () => {
  it('shows global active count 1 from /api/core/health even when latest 20 runs are all completed', async () => {
    const completed = makeCompletedRuns(20);
    const h = createDashboardHarness({
      apiFetch: async (url) => {
        if (url === '/api/core/health') return makeHealthResponse(1);
        if (url.startsWith('/api/core/runs')) return { runs: completed };
        if (url === '/api/core/capabilities') return makeHealthyCapabilities();
        throw new Error(`unexpected apiFetch: ${url}`);
      },
    });
    try {
      h.render();
      await flush();
      const view = h.render();
      const activeCard = view.getMetric('活跃任务');
      expect(String(activeCard.value)).toBe('1');
      expect(activeCard.hint).not.toContain('暂无活跃任务');
      expect(view.fullText).not.toContain('暂无活跃任务');
    } finally {
      h.unmount();
    }
  });

  it('shows 0 and 暂无活跃任务 only when /api/core/health explicitly reports runsActive: 0', async () => {
    const h = createDashboardHarness({
      apiFetch: async (url) => {
        if (url === '/api/core/health') return makeHealthResponse(0);
        if (url.startsWith('/api/core/runs')) return { runs: makeCompletedRuns(20) };
        if (url === '/api/core/capabilities') return makeHealthyCapabilities();
        throw new Error(`unexpected apiFetch: ${url}`);
      },
    });
    try {
      h.render();
      await flush();
      const view = h.render();
      const activeCard = view.getMetric('活跃任务');
      expect(String(activeCard.value)).toBe('0');
      expect(activeCard.hint).toContain('暂无活跃任务');
    } finally {
      h.unmount();
    }
  });

  it('shows 加载中 and — while /api/core/health is pending, never 暂无活跃任务', async () => {
    const pendingHealth = deferred<ReturnType<typeof makeHealthResponse>>();
    const h = createDashboardHarness({
      apiFetch: async (url) => {
        if (url === '/api/core/health') return pendingHealth.promise;
        if (url.startsWith('/api/core/runs')) return { runs: makeCompletedRuns(20) };
        if (url === '/api/core/capabilities') return makeHealthyCapabilities();
        throw new Error(`unexpected apiFetch: ${url}`);
      },
    });
    try {
      h.render();
      await flush();
      const view = h.render();
      const activeCard = view.getMetric('活跃任务');
      expect(String(activeCard.value)).toBe('—');
      expect(activeCard.hint).toContain('加载中');
      expect(activeCard.hint).not.toContain('暂无活跃任务');
    } finally {
      pendingHealth.resolve(makeHealthResponse(0));
      h.unmount();
    }
  });

  it('shows 加载失败 and — when /api/core/health errors or returns malformed runsActive', async () => {
    const hErr = createDashboardHarness({
      apiFetch: async (url) => {
        if (url === '/api/core/health') throw new Error('health 500');
        if (url.startsWith('/api/core/runs')) return { runs: makeCompletedRuns(5) };
        if (url === '/api/core/capabilities') return makeHealthyCapabilities();
        throw new Error(`unexpected apiFetch: ${url}`);
      },
    });
    try {
      hErr.render();
      await flush();
      const view = hErr.render();
      const activeCard = view.getMetric('活跃任务');
      expect(String(activeCard.value)).toBe('—');
      expect(activeCard.hint).toContain('加载失败');
      expect(activeCard.hint).not.toContain('暂无活跃任务');
    } finally {
      hErr.unmount();
    }

    const malformedPayloads: unknown[] = [
      { ok: true },
      { ok: true, runsActive: '1' },
      { ok: true, runsActive: -1 },
      { ok: true, runsActive: 1.5 },
    ];
    for (const payload of malformedPayloads) {
      const hBad = createDashboardHarness({
        apiFetch: async (url) => {
          if (url === '/api/core/health') return payload;
          if (url.startsWith('/api/core/runs')) return { runs: makeCompletedRuns(2) };
          if (url === '/api/core/capabilities') return makeHealthyCapabilities();
          throw new Error(`unexpected apiFetch: ${url}`);
        },
      });
      try {
        hBad.render();
        await flush();
        const view = hBad.render();
        const activeCard = view.getMetric('活跃任务');
        expect(String(activeCard.value), JSON.stringify(payload)).toBe('—');
        expect(activeCard.hint, JSON.stringify(payload)).toContain('加载失败');
        expect(activeCard.hint, JSON.stringify(payload)).not.toContain('暂无活跃任务');
      } finally {
        hBad.unmount();
      }
    }
  });

  it('recovers cleanly from health failure when clicking 刷新 after backend heals', async () => {
    let healthy = false;
    const h = createDashboardHarness({
      apiFetch: async (url) => {
        if (url === '/api/core/health') {
          if (!healthy) throw new Error('temporary failure');
          return makeHealthResponse(2);
        }
        if (url.startsWith('/api/core/runs')) return { runs: makeCompletedRuns(20) };
        if (url === '/api/core/capabilities') return makeHealthyCapabilities();
        throw new Error(`unexpected apiFetch: ${url}`);
      },
    });
    try {
      h.render();
      await flush();
      const failed = h.render();
      expect(String(failed.getMetric('活跃任务').value)).toBe('—');
      expect(failed.getMetric('活跃任务').hint).toContain('加载失败');

      healthy = true;
      failed.clickButton('刷新');
      await flush();
      const recovered = h.render();
      expect(String(recovered.getMetric('活跃任务').value)).toBe('2');
      expect(recovered.getMetric('活跃任务').hint).not.toContain('暂无活跃任务');
      expect(recovered.getMetric('活跃任务').hint).not.toContain('加载失败');
    } finally {
      h.unmount();
    }
  });
});

describe('DashboardPage and PluginsPage loading/error states never masquerade as 未安装/未启用/暂无插件', () => {
  it('shows 加载中 for 已启用插件 card and both main track cards when pluginsLoading is true', async () => {
    const h = createDashboardHarness({
      initialProps: { plugins: [], pluginsLoading: true, pluginsError: null },
      apiFetch: async (url) => {
        if (url === '/api/core/health') return makeHealthResponse(0);
        if (url.startsWith('/api/core/runs')) return { runs: [] };
        if (url === '/api/core/capabilities') return makeHealthyCapabilities();
        throw new Error(`unexpected apiFetch: ${url}`);
      },
    });
    try {
      h.render();
      await flush();
      const view = h.render();
      const pluginCard = view.getMetric('已启用插件');
      expect(metricText(pluginCard)).toContain('加载中');
      expect(metricText(pluginCard)).not.toContain('未启用');
      expect(String(pluginCard.value)).not.toBe('0 / 0');

      for (const title of ['训练', 'ComfyUI'] as const) {
        const text = view.getTrackCardText(title);
        expect(text, title).toContain('加载中');
        expect(text, title).not.toContain('未安装');
        expect(text, title).not.toContain('前往安装');
        expect(text, title).not.toContain('未启用');
      }
    } finally {
      h.unmount();
    }
  });

  it('shows 加载失败 with 重试 CTA for 已启用插件 and both main tracks when pluginsError is set', async () => {
    const onRetryPlugins = vi.fn();
    const h = createDashboardHarness({
      initialProps: {
        plugins: [],
        pluginsLoading: false,
        pluginsError: '连接失败',
        onRetryPlugins,
      },
      apiFetch: async (url) => {
        if (url === '/api/core/health') return makeHealthResponse(0);
        if (url.startsWith('/api/core/runs')) return { runs: [] };
        if (url === '/api/core/capabilities') return makeHealthyCapabilities();
        throw new Error(`unexpected apiFetch: ${url}`);
      },
    });
    try {
      h.render();
      await flush();
      const view = h.render();
      const pluginCard = view.getMetric('已启用插件');
      expect(metricText(pluginCard)).toContain('加载失败');
      expect(metricText(pluginCard)).not.toContain('未启用');
      expect(String(pluginCard.value)).not.toBe('0 / 0');

      for (const title of ['训练', 'ComfyUI'] as const) {
        const text = view.getTrackCardText(title);
        expect(text, title).toContain('加载失败');
        expect(text, title).toContain('重试');
        expect(text, title).not.toContain('未安装');
        expect(text, title).not.toContain('前往安装');
        expect(text, title).not.toContain('未启用');
      }

      view.clickButton('重试');
      expect(onRetryPlugins).toHaveBeenCalledTimes(1);
    } finally {
      h.unmount();
    }
  });

  it('shows 加载中 and 加载失败 for 算力池, 训练引擎, and capability pills when capabilities query is pending or fails', async () => {
    const pendingCap = deferred<ReturnType<typeof makeHealthyCapabilities>>();
    const hLoad = createDashboardHarness({
      initialProps: { plugins: [makeCustomPlugin()], pluginsLoading: false, pluginsError: null },
      apiFetch: async (url) => {
        if (url === '/api/core/health') return makeHealthResponse(0);
        if (url.startsWith('/api/core/runs')) return { runs: [] };
        if (url === '/api/core/capabilities') return pendingCap.promise;
        throw new Error(`unexpected apiFetch: ${url}`);
      },
    });
    try {
      hLoad.render();
      await flush();
      const view = hLoad.render();
      for (const label of ['算力池', '训练引擎'] as const) {
        const card = view.getMetric(label);
        expect(metricText(card), label).toContain('加载中');
        expect(metricText(card), label).not.toContain('未启用');
        expect(String(card.value), label).not.toBe('0');
      }
      for (const pill of ['算力', '缓存', '队列'] as const) {
        const text = view.getCapPillText(pill);
        expect(text, pill).toContain('加载中');
        expect(text, pill).not.toContain('未启用');
      }
    } finally {
      pendingCap.resolve(makeHealthyCapabilities());
      hLoad.unmount();
    }

    const hErr = createDashboardHarness({
      initialProps: { plugins: [makeCustomPlugin()], pluginsLoading: false, pluginsError: null },
      apiFetch: async (url) => {
        if (url === '/api/core/health') return makeHealthResponse(0);
        if (url.startsWith('/api/core/runs')) return { runs: [] };
        if (url === '/api/core/capabilities') throw new Error('cap 500');
        throw new Error(`unexpected apiFetch: ${url}`);
      },
    });
    try {
      hErr.render();
      await flush();
      const view = hErr.render();
      for (const label of ['算力池', '训练引擎'] as const) {
        const card = view.getMetric(label);
        expect(metricText(card), label).toContain('加载失败');
        expect(metricText(card), label).not.toContain('未启用');
        expect(String(card.value), label).not.toBe('0');
      }
      for (const pill of ['算力', '缓存', '队列'] as const) {
        const text = view.getCapPillText(pill);
        expect(text, pill).toContain('加载失败');
        expect(text, pill).not.toContain('未启用');
      }
    } finally {
      hErr.unmount();
    }
  });

  it('prevents PluginsPage from showing 暂无插件 during pluginsLoading or pluginsError', () => {
    const loadingHtml = renderPluginsSsr({
      plugins: [],
      pluginsLoading: true,
      pluginsError: null,
      onRefresh: () => {},
    });
    expect(loadingHtml).toContain('加载中');
    expect(loadingHtml).not.toContain('暂无插件');

    const errorHtml = renderPluginsSsr({
      plugins: [],
      pluginsLoading: false,
      pluginsError: '断连',
      onRefresh: () => {},
    });
    expect(errorHtml).toContain('加载失败');
    expect(errorHtml).not.toContain('暂无插件');
  });

  it('wires pluginsLoading/pluginsError/onRetryPlugins through App.tsx', () => {
    const sf = ts.createSourceFile(
      APP_PATH,
      fs.readFileSync(APP_PATH, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const dash = findJsxOpenings(sf, 'DashboardPage');
    expect(dash).toHaveLength(1);
    const dashAttrs = getJsxAttrNames(dash[0]!, sf);
    expect(dashAttrs).toContain('pluginsLoading');
    expect(dashAttrs).toContain('pluginsError');
    expect(dashAttrs).toContain('onRetryPlugins');

    const plugins = findJsxOpenings(sf, 'PluginsPage');
    expect(plugins).toHaveLength(1);
    const pluginAttrs = getJsxAttrNames(plugins[0]!, sf);
    expect(pluginAttrs).toContain('pluginsLoading');
    expect(pluginAttrs).toContain('pluginsError');
  });
});

describe('DashboardPage refresh fan-out and EventStreamProvider SSE invalidation', () => {
  it('refetches health, runs, capabilities, and invokes onRetryPlugins when clicking 刷新', async () => {
    const calls = { health: 0, runs: 0, capabilities: 0 };
    const onRetryPlugins = vi.fn();
    const h = createDashboardHarness({
      initialProps: { plugins: [], onRetryPlugins },
      apiFetch: async (url) => {
        if (url === '/api/core/health') {
          calls.health += 1;
          return makeHealthResponse(0);
        }
        if (url.startsWith('/api/core/runs')) {
          calls.runs += 1;
          return { runs: [] };
        }
        if (url === '/api/core/capabilities') {
          calls.capabilities += 1;
          return makeHealthyCapabilities();
        }
        throw new Error(`unexpected apiFetch: ${url}`);
      },
    });
    try {
      h.render();
      await flush();
      expect(calls).toEqual({ health: 1, runs: 1, capabilities: 1 });
      expect(onRetryPlugins).toHaveBeenCalledTimes(0);

      h.render().clickButton('刷新');
      await flush();
      expect(calls).toEqual({ health: 2, runs: 2, capabilities: 2 });
      expect(onRetryPlugins).toHaveBeenCalledTimes(1);
    } finally {
      h.unmount();
    }
  });

  it('invalidates and refetches ["runs", "health"] on SSE run.updated and reconnect', async () => {
    const prevEventSource = globalThis.EventSource;
    FakeEventSource.instances = [];
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const qc = makeQueryClient();
    let healthCount = 1;
    let healthCalls = 0;

    const dash = createDashboardHarness({
      qc,
      apiFetch: async (url) => {
        if (url === '/api/core/health') {
          healthCalls += 1;
          return makeHealthResponse(healthCount);
        }
        if (url.startsWith('/api/core/runs')) return { runs: makeCompletedRuns(5) };
        if (url === '/api/core/capabilities') return makeHealthyCapabilities();
        throw new Error(`unexpected apiFetch: ${url}`);
      },
    });
    const stream = mountEventStreamHarness(qc);

    try {
      dash.render();
      await flush();
      expect(qc.getQueryState(['runs', 'health'])?.status).toBe('success');
      expect(healthCalls).toBe(1);
      expect(String(dash.render().getMetric('活跃任务').value)).toBe('1');

      const es1 = FakeEventSource.instances[0]!;
      expect(es1).toBeDefined();
      es1.emit('connected');
      await flush();
      expect(healthCalls).toBe(1);

      healthCount = 3;
      es1.emit('stelaxis', JSON.stringify({ type: 'run.updated', run: makeRun('live-1', 'running') }));
      await flush();
      expect(healthCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(200);
      await flush();
      expect(healthCalls).toBe(2);
      expect(String(dash.render().getMetric('活跃任务').value)).toBe('3');

      const detail = ['run-detail', 'live-1'];
      qc.setQueryData(detail, { run: makeRun('live-1', 'running'), logs: [] });
      es1.emit('stelaxis', JSON.stringify({
        type: 'run.log', runId: 'live-1', entry: { seq: 1, message: 'fixture log' },
      }));
      await vi.advanceTimersByTimeAsync(100);
      expect(qc.getQueryData(detail)).toMatchObject({ logs: [{ seq: 1, message: 'fixture log' }] });

      healthCount = 0;
      es1.onerror?.();
      vi.advanceTimersByTime(2500);
      const es2 = FakeEventSource.instances[1]!;
      expect(es2).toBeDefined();
      es2.emit('connected');
      await flush();
      expect(healthCalls).toBe(3);
      const afterReconnect = dash.render().getMetric('活跃任务');
      expect(String(afterReconnect.value)).toBe('0');
      expect(afterReconnect.hint).toContain('暂无活跃任务');
    } finally {
      stream.unmount();
      dash.unmount();
      qc.clear();
      vi.useRealTimers();
      globalThis.EventSource = prevEventSource;
    }
  });
});

it('labels only the dashboard metrics that came from the previous snapshot', async () => {
  const h = createDashboardHarness({
    apiFetch: async (url) => {
      if (url === '/api/core/capabilities') return makeHealthyCapabilities();
      if (url === '/api/core/dashboard') return { balanceCu: 0, cachedBytes: 2048, queuedCount: 3, stale: ['balanceCu', 'cachedBytes'] };
      if (url === '/api/core/health') return makeHealthResponse(0);
      if (url.startsWith('/api/core/runs')) return { runs: [] };
      throw new Error(`unexpected apiFetch: ${url}`);
    },
  });
  try {
    h.render();
    await flush();
    h.render();
    await flush();
    const page = h.render();
    expect(page.getCapPillText('算力')).toContain('0 CU上次记录');
    expect(page.getCapPillText('缓存')).toContain('2 KiB上次记录');
    expect(page.getCapPillText('队列')).not.toContain('上次记录');
    expect(page.getMetric('算力池').hint).toBe('上次记录');
  } finally { h.unmount(); }
});
