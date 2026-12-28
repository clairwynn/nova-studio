import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import type {
  PluginCategory,
  PluginDescriptor,
  PluginGroup,
  PluginGroupSummary,
  SidebarNavItem,
} from '@stelaxis/plugin-sdk';
import * as hostDiscovery from '../src/lib/hostDiscovery.js';
import {
  resolveMainTracks,
  type CoreCapabilitiesSummary,
  type MainTrackStatus,
} from '../src/lib/hostDiscovery.js';
import { DashboardPage } from '../src/pages/DashboardPage.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_PATH = path.resolve(HERE, '../src/pages/DashboardPage.tsx');
const DASHBOARD_JS = ts.transpileModule(fs.readFileSync(DASHBOARD_PATH, 'utf8'), {
  fileName: 'DashboardPage.tsx',
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
  },
}).outputText;

const NON_WORKLOAD_CATEGORIES: readonly PluginCategory[] = [
  'utility',
  'training-engine',
  'dataset',
  'compute-provider',
  'storage',
  'automation',
];

const TRACK_IDS = ['training', 'comfyui'] as const;

const ALL_MAIN_TRACK_STATUSES: readonly MainTrackStatus[] = [
  'active',
  'hidden',
  'no-nav',
  'disabled',
  'error',
  'missing',
];

interface PluginOpts {
  id: string;
  name: string;
  category: PluginCategory;
  group?: PluginGroup;
  status?: 'active' | 'disabled' | 'error';
  enabled?: boolean;
  description?: string;
  lastError?: string | null;
  navItems?: PluginDescriptor['manifest']['contributes']['navItems'];
  withNav?: boolean;
  navHidden?: boolean;
  navOrder?: number;
  withClientEntry?: boolean;
  entry?: PluginDescriptor['manifest']['entry'];
}

function makePlugin(opts: PluginOpts): PluginDescriptor {
  const status = opts.status ?? 'active';
  const enabled = opts.enabled ?? status !== 'disabled';
  const navItems = opts.navItems ?? (opts.withNav === false ? [] : [{
    id: 'main',
    label: opts.name,
    description: opts.description ?? `${opts.name}页面`,
    path: `/p/${opts.id}`,
    icon: 'Puzzle',
    order: opts.navOrder ?? 10,
    section: 'workspace' as const,
    ...(opts.navHidden !== undefined ? { hiddenInSidebar: opts.navHidden } : {}),
  }]);
  const entry = opts.entry ?? (opts.withClientEntry === false ? { server: 'dist/server.mjs' } : { client: 'dist/client.mjs' });
  return {
    manifest: {
      id: opts.id,
      name: opts.name,
      version: '1.0.0',
      apiVersion: '2',
      category: opts.category,
      description: opts.description ?? `${opts.name}描述`,
      entry,
      contributes: {
        ...(opts.group ? { group: opts.group } : {}),
        navItems,
        topbarWidget: false,
        settings: [],
      },
      permissions: [],
    },
    sourceType: 'user',
    sourcePath: `/fixtures/${opts.id}`,
    enabled,
    status,
    lastError: opts.lastError ?? null,
    loadedAt: status === 'active' ? 1700000000000 : null,
  };
}

function makeGroupSummary(group: PluginGroup, plugins: readonly PluginDescriptor[]): PluginGroupSummary {
  const active = plugins.filter((p) => p.status === 'active');
  return {
    id: group,
    label: group,
    order: 10,
    totalCount: plugins.length,
    activeCount: active.length,
    pluginIds: plugins.map((p) => p.manifest.id),
    plugins: [...plugins],
    dependencies: [],
  };
}

function makeNavItem(plugin: PluginDescriptor, group: PluginGroup, hiddenInSidebar?: boolean): SidebarNavItem {
  const first = plugin.manifest.contributes.navItems[0];
  return {
    id: first?.id ?? 'spoofed',
    label: first?.label ?? plugin.manifest.name,
    description: first?.description ?? plugin.manifest.description,
    path: first?.path ?? `/p/${plugin.manifest.id}`,
    icon: first?.icon ?? 'Puzzle',
    order: first?.order ?? 10,
    section: first?.section ?? 'workspace',
    ...(hiddenInSidebar !== undefined ? { hiddenInSidebar } : {}),
    pluginId: plugin.manifest.id,
    group,
    category: plugin.manifest.category,
  };
}

function makeQueryClient(): QueryClient {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  qc.setQueryData(['runs'], { runs: [] });
  qc.setQueryData(['runs', 'health'], { ok: true, runsActive: 0 });
  qc.setQueryData(['capabilities'], {
    computeProviders: [{ id: 'vendor.gpu-pool', displayName: 'GPU' }],
    trainingEngines: [{ id: 'vendor.lora-eng', displayName: 'LoRA' }],
    hasStorageProvider: true,
  } satisfies CoreCapabilitiesSummary);
  return qc;
}

function renderDashboardHtml(plugins: PluginDescriptor[], navigation?: SidebarNavItem[]): string {
  const qc = makeQueryClient();
  try {
    return renderToStaticMarkup(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/'] },
          React.createElement(DashboardPage, { plugins, navigation }),
        ),
      ),
    );
  } finally {
    qc.clear();
  }
}

interface VNode {
  type: unknown;
  props?: Record<string, unknown>;
}

const isVNode = (v: unknown): v is VNode => typeof v === 'object' && v !== null && 'type' in v;

const textOf = (n: unknown): string => {
  if (typeof n === 'string' || typeof n === 'number') return String(n);
  if (Array.isArray(n)) return n.map(textOf).join('');
  return isVNode(n) ? textOf(n.props?.children) : '';
};

interface CardSnapshot {
  title: string;
  badge: string;
  ctaLabel: string;
  subtitle: string;
  subtitleTitle: string;
  clickCta: () => string;
}

function inspectDashboardCards(plugins: PluginDescriptor[], navigation?: SidebarNavItem[]): Record<'training' | 'comfyui', CardSnapshot> {
  const navCalls: string[] = [];
  const states: unknown[] = [];
  let stateIx = 0;
  let idIx = 0;

  const reactShim = {
    Fragment: 'Fragment',
    createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
      type,
      props: { ...(props ?? {}), ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) },
    }),
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const k = stateIx++;
      if (!(k in states)) states[k] = typeof init === 'function' ? (init as () => T)() : init;
      return [
        states[k] as T,
        (next) => { states[k] = typeof next === 'function' ? (next as (prev: T) => T)(states[k] as T) : next; },
      ];
    },
    useRef<T>(init: T): { current: T } { return reactShim.useState({ current: init })[0]; },
    useEffect(): void {},
    useMemo<T>(factory: () => T): T { return factory(); },
    useCallback<T extends (...args: never[]) => unknown>(fn: T): T { return fn; },
    useId(): string { return `id-${idIx++}`; },
  };

  const jsx = (type: unknown, props?: Record<string, unknown>): VNode => ({ type, props });
  const proxy = new Proxy<Record<string, unknown>>({}, {
    get: (_target, prop) => (typeof prop === 'string' ? prop : undefined),
  });

  const deps: Record<string, unknown> = {
    react: { ...reactShim, default: reactShim },
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'react-router-dom': { useNavigate: () => (to: string) => { navCalls.push(to); } },
    '@tanstack/react-query': {
      useQuery: (opts: { queryKey: readonly unknown[] }) => {
        const key = opts.queryKey[0];
        const sub = opts.queryKey[1];
        if (key === 'runs' && sub === 'health') {
          return { data: { ok: true, runsActive: 0 }, isLoading: false, isError: false, refetch: async () => undefined };
        }
        if (key === 'runs') {
          return { data: { runs: [] }, isLoading: false, isError: false, refetch: async () => undefined };
        }
        if (key === 'capabilities') {
          return {
            data: { computeProviders: [], trainingEngines: [], hasStorageProvider: false },
            isLoading: false,
            isError: false,
            refetch: async () => undefined,
          };
        }
        return { data: undefined, isLoading: false, isError: false, refetch: async () => undefined };
      },
    },
    'lucide-react': proxy,
    '@stelaxis/ui': proxy,
    '../components/LegacyHistory.js': { LegacyHistory: () => null },
    '../lib/api.js': { apiFetch: async () => ({}) },
    '../lib/hostDiscovery.js': hostDiscovery,
  };

  const mod: { DashboardPage?: (props: { plugins: PluginDescriptor[]; navigation?: SidebarNavItem[] }) => VNode } = {};
  (new Function('exports', 'require', DASHBOARD_JS) as (e: Record<string, unknown>, r: (id: string) => unknown) => void)(
    mod,
    (id) => deps[id] ?? {},
  );

  const tree = mod.DashboardPage!({ plugins, navigation });
  const cards: Partial<Record<'training' | 'comfyui', CardSnapshot>> = {};

  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!isVNode(node)) return;
    if (node.type === 'Card') {
      const cardText = textOf(node.props?.children);
      const trackId = cardText.includes('训练') ? 'training' : cardText.includes('ComfyUI') ? 'comfyui' : null;
      if (trackId) {
        let badge = '';
        let ctaLabel = '';
        let subtitle = '';
        let subtitleTitle = '';
        let onClick: (() => void) | undefined;
        const innerWalk = (cur: unknown): void => {
          if (Array.isArray(cur)) { cur.forEach(innerWalk); return; }
          if (!isVNode(cur)) return;
          if (cur.type === 'Badge' && !badge) badge = textOf(cur.props?.children);
          if (cur.type === 'p' && !subtitleTitle && typeof cur.props?.title === 'string') {
            subtitleTitle = cur.props.title;
            subtitle = textOf(cur.props?.children);
          }
          if (cur.type === 'Button' && !ctaLabel) {
            ctaLabel = textOf(cur.props?.children);
            onClick = cur.props?.onClick as (() => void) | undefined;
          }
          innerWalk(cur.props?.children);
        };
        innerWalk(node.props?.children);
        cards[trackId] = {
          title: trackId === 'training' ? '训练' : 'ComfyUI',
          badge,
          ctaLabel,
          subtitle,
          subtitleTitle,
          clickCta: () => {
            navCalls.length = 0;
            expect(onClick, `missing CTA handler for ${trackId}`).toBeTypeOf('function');
            onClick!();
            expect(navCalls).toHaveLength(1);
            return navCalls[0]!;
          },
        };
      }
    }
    walk(node.props?.children);
  };
  walk(tree);

  expect(cards.training, 'missing training track card').toBeDefined();
  expect(cards.comfyui, 'missing comfyui track card').toBeDefined();
  return {
    training: cards.training!,
    comfyui: cards.comfyui!,
  };
}

function captureCtaTarget(plugins: PluginDescriptor[], trackId: 'training' | 'comfyui', navigation?: SidebarNavItem[]): string {
  return inspectDashboardCards(plugins, navigation)[trackId].clickCta();
}

function extractCardHtml(html: string, title: string, nextTitle?: string): string {
  const start = html.indexOf(title);
  expect(start, `card title ${title} missing in HTML`).toBeGreaterThanOrEqual(0);
  const end = nextTitle ? html.indexOf(nextTitle, start + title.length) : html.indexOf('</section>', start + title.length);
  expect(end, `card end after ${title} missing in HTML`).toBeGreaterThan(start);
  return html.slice(start, end);
}

describe('Defect 6: resolveMainTracks strict workload-only contract', () => {
  it('rejects every non-workload category when active with visible nav in training and comfyui', () => {
    const violations: string[] = [];
    for (const group of TRACK_IDS) {
      for (const category of NON_WORKLOAD_CATEGORIES) {
        const plugin = makePlugin({
          id: `acme.nonwl-${group}-${category}`,
          name: `${category}工具`,
          category,
          group,
          status: 'active',
        });
        const nav = [makeNavItem(plugin, group, false)];
        const groups = [makeGroupSummary(group, [plugin])];
        for (const [mode, tracks] of [
          ['implicit', resolveMainTracks([plugin])],
          ['explicit-groups-nav', resolveMainTracks([plugin], groups, nav)],
        ] as const) {
          const entry = tracks.find((t) => t.id === group)!;
          if (entry.status !== 'missing' || entry.available !== false || entry.navPath !== null || entry.lastError !== null || entry.fallbackPath !== `/plugins?group=${group}`) {
            violations.push(`${group}/${category}/${mode} -> status=${entry.status} available=${entry.available} navPath=${entry.navPath} lastError=${entry.lastError}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('never promotes non-workload error or disabled status to either main track', () => {
    const violations: string[] = [];
    for (const group of TRACK_IDS) {
      for (const category of NON_WORKLOAD_CATEGORIES) {
        for (const status of ['error', 'disabled'] as const) {
          const plugin = makePlugin({
            id: `acme.bad-${group}-${category}-${status}`,
            name: `${category}-${status}`,
            category,
            group,
            status,
            lastError: status === 'error' ? `${category} 崩溃原因` : null,
          });
          const groups = [makeGroupSummary(group, [plugin])];
          for (const [mode, tracks] of [
            ['implicit', resolveMainTracks([plugin])],
            ['explicit-groups', resolveMainTracks([plugin], groups)],
          ] as const) {
            const entry = tracks.find((t) => t.id === group)!;
            if (entry.status !== 'missing' || entry.available !== false || entry.navPath !== null || entry.lastError !== null || entry.fallbackPath !== `/plugins?group=${group}`) {
              violations.push(`${group}/${category}/${status}/${mode} -> status=${entry.status} lastError=${entry.lastError} pluginName=${entry.pluginName}`);
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('rejects mixed batches of all 6 non-workload plugins across active and error states', () => {
    const activeAll = TRACK_IDS.flatMap((group) =>
      NON_WORKLOAD_CATEGORIES.map((category) => makePlugin({
        id: `acme.mix-ok-${group}-${category}`,
        name: `混装-${category}`,
        category,
        group,
        status: 'active',
      })),
    );
    const activeRes = resolveMainTracks(
      activeAll,
      TRACK_IDS.map((g) => makeGroupSummary(g, activeAll.filter((p) => p.manifest.contributes.group === g))),
      activeAll.map((p) => makeNavItem(p, p.manifest.contributes.group!, false)),
    );
    for (const entry of activeRes) {
      expect(entry).toMatchObject({
        available: false,
        status: 'missing',
        navPath: null,
        lastError: null,
        fallbackPath: `/plugins?group=${entry.id}`,
      });
    }

    const errorAll = TRACK_IDS.flatMap((group) =>
      NON_WORKLOAD_CATEGORIES.map((category) => makePlugin({
        id: `acme.mix-err-${group}-${category}`,
        name: `坏件-${category}`,
        category,
        group,
        status: 'error',
        lastError: `${category} failure`,
      })),
    );
    const errorRes = resolveMainTracks(
      errorAll,
      TRACK_IDS.map((g) => makeGroupSummary(g, errorAll.filter((p) => p.manifest.contributes.group === g))),
    );
    for (const entry of errorRes) {
      expect(entry).toMatchObject({
        available: false,
        status: 'missing',
        navPath: null,
        lastError: null,
        fallbackPath: `/plugins?group=${entry.id}`,
      });
      expect(entry.pluginName).toBeUndefined();
    }
  });

  it('reports all 6 workload states accurately with exact fallback paths and preserves error detail', () => {
    expect(ALL_MAIN_TRACK_STATUSES).toEqual(['active', 'hidden', 'no-nav', 'disabled', 'error', 'missing']);

    const longErr = '激活异常：这是一个超过十八个字符的真实工作负载错误详情摘要文本';
    const cases: { state: MainTrackStatus; plugins: (g: 'training' | 'comfyui') => PluginDescriptor[]; navigation?: (g: 'training' | 'comfyui') => SidebarNavItem[]; expectedNav?: (g: 'training' | 'comfyui') => string | null; expectedErr?: string | null }[] = [
      {
        state: 'active',
        plugins: (g) => [makePlugin({ id: `vendor.custom-${g}-v9`, name: `自定义${g}`, category: 'workload', group: g, status: 'active' })],
        expectedNav: (g) => `/p/vendor.custom-${g}-v9`,
        expectedErr: null,
      },
      {
        state: 'hidden',
        plugins: (g) => [makePlugin({ id: `vendor.hidden-${g}`, name: `隐藏${g}`, category: 'workload', group: g, status: 'active', navHidden: true })],
        navigation: (g) => [makeNavItem(makePlugin({ id: `vendor.hidden-${g}`, name: `隐藏${g}`, category: 'workload', group: g, status: 'active', navHidden: true }), g, false)],
        expectedNav: () => null,
        expectedErr: null,
      },
      {
        state: 'no-nav',
        plugins: (g) => [makePlugin({ id: `vendor.nonav-${g}`, name: `无入口${g}`, category: 'workload', group: g, status: 'active', withNav: false })],
        expectedNav: () => null,
        expectedErr: null,
      },
      {
        state: 'disabled',
        plugins: (g) => [makePlugin({ id: `vendor.off-${g}`, name: `停用${g}`, category: 'workload', group: g, status: 'disabled' })],
        expectedNav: () => null,
        expectedErr: null,
      },
      {
        state: 'error',
        plugins: (g) => [makePlugin({ id: `vendor.err-${g}`, name: `故障${g}`, category: 'workload', group: g, status: 'error', lastError: longErr })],
        expectedNav: () => null,
        expectedErr: longErr,
      },
      {
        state: 'missing',
        plugins: () => [],
        expectedNav: () => null,
        expectedErr: null,
      },
    ];

    for (const group of TRACK_IDS) {
      for (const tc of cases) {
        const list = tc.plugins(group);
        const nav = tc.navigation?.(group);
        const entry = resolveMainTracks(list, undefined, nav).find((t) => t.id === group)!;
        expect(entry.status, `${group}/${tc.state}`).toBe(tc.state);
        expect(entry.available, `${group}/${tc.state} available`).toBe(tc.state === 'active');
        expect(entry.navPath, `${group}/${tc.state} navPath`).toBe(tc.expectedNav ? tc.expectedNav(group) : null);
        expect(entry.fallbackPath, `${group}/${tc.state} fallbackPath`).toBe(`/plugins?group=${group}`);
        expect(entry.lastError, `${group}/${tc.state} lastError`).toBe(tc.expectedErr ?? null);
        if (tc.state === 'error') {
          expect(Array.from(entry.subtitle).length).toBeLessThanOrEqual(18);
        }
      }
    }
  });

  it('treats active workload with empty entry (no client) as no-nav even if navItems are declared', () => {
    const noClientBoth = TRACK_IDS.map((g) => makePlugin({
      id: `thirdparty.noclient-${g}`,
      name: `缺前端${g}`,
      category: 'workload',
      group: g,
      status: 'active',
      entry: {},
    }));
    const noClientTracks = resolveMainTracks(noClientBoth);
    for (const group of TRACK_IDS) {
      expect(noClientTracks.find((t) => t.id === group)).toMatchObject({
        status: 'no-nav',
        available: false,
        navPath: null,
        lastError: null,
        fallbackPath: `/plugins?group=${group}`,
      });
    }

    const serverOnlyNoNav = TRACK_IDS.map((g) => makePlugin({
      id: `thirdparty.serveronly-${g}`,
      name: `纯后端${g}`,
      category: 'workload',
      group: g,
      status: 'active',
      withNav: false,
      withClientEntry: false,
    }));
    const serverOnlyTracks = resolveMainTracks(serverOnlyNoNav);
    for (const group of TRACK_IDS) {
      expect(serverOnlyTracks.find((t) => t.id === group)).toMatchObject({
        status: 'no-nav',
        available: false,
        navPath: null,
        lastError: null,
        fallbackPath: `/plugins?group=${group}`,
      });
    }
  });

  it('handles third-party workload IDs, partial hidden nav items, wrong-group isolation, and non-workload noise', () => {
    const plugins: PluginDescriptor[] = [
      makePlugin({
        id: 'org.lab-9.train-engine-ui',
        name: '实验室炼丹',
        category: 'workload',
        group: 'training',
        status: 'active',
        navItems: [
          { id: 'hidden-tab', label: '隐藏页', path: '/p/org.lab-9.train-engine-ui/hidden', icon: 'Puzzle', order: 1, section: 'workspace', hiddenInSidebar: true },
          { id: 'main-tab', label: '可见页', path: '/p/org.lab-9.train-engine-ui/main', icon: 'Puzzle', order: 2, section: 'workspace' },
        ],
      }),
      makePlugin({
        id: 'org.lab-9.bad-util',
        name: '坏工具',
        category: 'utility',
        group: 'training',
        status: 'error',
        lastError: 'utility boom',
      }),
      makePlugin({
        id: 'org.lab-9.sys-workload',
        name: '系统工作负载',
        category: 'workload',
        group: 'system',
        status: 'active',
      }),
      makePlugin({
        id: 'org.lab-9.comfy-engine',
        name: '画布引擎',
        category: 'training-engine',
        group: 'comfyui',
        status: 'active',
      }),
    ];
    const [training, comfyui] = resolveMainTracks(plugins, undefined, undefined, {
      computeProviders: [{ id: 'vendor.gpu', displayName: 'GPU' }],
      trainingEngines: [{ id: 'vendor.eng', displayName: 'LoRA' }],
      hasStorageProvider: true,
    });
    expect(training).toMatchObject({
      status: 'active',
      available: true,
      navPath: '/p/org.lab-9.train-engine-ui/main',
      pluginName: '实验室炼丹',
      lastError: null,
      fallbackPath: '/plugins?group=training',
      subtitle: '1 引擎 · 1 算力就绪',
    });
    expect(comfyui).toMatchObject({
      status: 'missing',
      available: false,
      navPath: null,
      lastError: null,
      fallbackPath: '/plugins?group=comfyui',
    });

    const hiddenWithNoise = resolveMainTracks([
      makePlugin({ id: 'org.lab-9.wl-hidden', name: '隐藏负载', category: 'workload', group: 'training', status: 'active', navHidden: true }),
      makePlugin({ id: 'org.lab-9.noise-eng', name: '噪声引擎', category: 'training-engine', group: 'training', status: 'active' }),
      makePlugin({ id: 'org.lab-9.noise-util', name: '噪声工具', category: 'utility', group: 'training', status: 'error', lastError: 'ignore me' }),
    ]);
    expect(hiddenWithNoise[0]).toMatchObject({
      status: 'hidden',
      available: false,
      navPath: null,
      lastError: null,
      fallbackPath: '/plugins?group=training',
    });
  });
});

describe('Defect 6: DashboardPage badges and filter CTAs across all 6 main track states', () => {
  it('renders distinct badges and filter CTAs for hidden, no-nav, disabled, error, and missing without mislabeling hidden or no-nav as 未安装', () => {
    const activePlugins = [
      makePlugin({ id: 'vendor.train-live', name: '炼丹主线', category: 'workload', group: 'training', status: 'active' }),
      makePlugin({ id: 'vendor.comfy-live', name: '画布主线', category: 'workload', group: 'comfyui', status: 'active' }),
    ];
    const hiddenAndNoNavPlugins = [
      makePlugin({ id: 'vendor.train-hide', name: '隐藏炼丹', category: 'workload', group: 'training', status: 'active', navHidden: true }),
      makePlugin({ id: 'vendor.comfy-nonav', name: '无入口画布', category: 'workload', group: 'comfyui', status: 'active', withNav: false }),
    ];
    const disabledAndErrorPlugins = [
      makePlugin({ id: 'vendor.train-off', name: '停用炼丹', category: 'workload', group: 'training', status: 'disabled' }),
      makePlugin({ id: 'vendor.comfy-err', name: '故障画布', category: 'workload', group: 'comfyui', status: 'error', lastError: '依赖缺失' }),
    ];
    const missingWithNoisePlugins = [
      makePlugin({ id: 'vendor.noise-t-util', name: '噪声工具', category: 'utility', group: 'training', status: 'active' }),
      makePlugin({ id: 'vendor.noise-c-eng', name: '噪声引擎', category: 'training-engine', group: 'comfyui', status: 'error', lastError: 'engine err' }),
    ];

    const activeCards = inspectDashboardCards(activePlugins);
    const hiddenNoNavCards = inspectDashboardCards(hiddenAndNoNavPlugins);
    const disabledErrorCards = inspectDashboardCards(disabledAndErrorPlugins);
    const missingCards = inspectDashboardCards(missingWithNoisePlugins);

    const byStatus: Record<MainTrackStatus, CardSnapshot> = {
      active: activeCards.training,
      hidden: hiddenNoNavCards.training,
      'no-nav': hiddenNoNavCards.comfyui,
      disabled: disabledErrorCards.training,
      error: disabledErrorCards.comfyui,
      missing: missingCards.training,
    };

    const nonActiveBadges = (['hidden', 'no-nav', 'disabled', 'error', 'missing'] as const).map((s) => byStatus[s].badge);
    expect(new Set(nonActiveBadges).size, `non-active badges must be distinct: ${JSON.stringify(nonActiveBadges)}`).toBe(5);

    expect(byStatus.active.badge).toContain('已就绪');
    expect(byStatus.active.ctaLabel).toContain('进入训练');
    expect(activeCards.comfyui.ctaLabel).toContain('进入 ComfyUI');

    expect(byStatus.hidden.badge).toMatch(/隐藏/);
    expect(byStatus.hidden.badge).not.toContain('未安装');
    expect(byStatus.hidden.badge).not.toContain('已就绪');
    expect(byStatus.hidden.badge).not.toContain('激活异常');
    expect(byStatus.hidden.badge).not.toContain('未启用');
    expect(byStatus.hidden.ctaLabel).not.toMatch(/前往安装|前往启用|前往排障|进入训练|进入 ComfyUI/);

    expect(byStatus['no-nav'].badge).toMatch(/无入口|暂无入口|未提供入口|无.*入口/);
    expect(byStatus['no-nav'].badge).not.toContain('未安装');
    expect(byStatus['no-nav'].badge).not.toContain('已就绪');
    expect(byStatus['no-nav'].badge).not.toContain('激活异常');
    expect(byStatus['no-nav'].badge).not.toContain('未启用');
    expect(byStatus['no-nav'].ctaLabel).not.toMatch(/前往安装|前往启用|前往排障|进入训练|进入 ComfyUI/);

    expect(byStatus.disabled.badge).toContain('未启用');
    expect(byStatus.disabled.ctaLabel).toContain('前往启用');

    expect(byStatus.error.badge).toContain('激活异常');
    expect(byStatus.error.ctaLabel).toContain('前往排障');

    expect(byStatus.missing.badge).toContain('未安装');
    expect(byStatus.missing.ctaLabel).toContain('前往安装');

    const htmlHiddenNoNav = renderDashboardHtml(hiddenAndNoNavPlugins);
    const hiddenHtml = extractCardHtml(htmlHiddenNoNav, '训练', '数据集');
    const noNavHtml = extractCardHtml(htmlHiddenNoNav, 'ComfyUI');
    expect(hiddenHtml).not.toContain('未安装');
    expect(hiddenHtml).not.toContain('前往安装');
    expect(hiddenHtml).toMatch(/隐藏/);
    expect(noNavHtml).not.toContain('未安装');
    expect(noNavHtml).not.toContain('前往安装');
    expect(noNavHtml).toMatch(/无入口|暂无入口|未提供入口|无.*入口/);

    const htmlMissingNoise = renderDashboardHtml(missingWithNoisePlugins);
    const tNoiseHtml = extractCardHtml(htmlMissingNoise, '训练', '数据集');
    const cNoiseHtml = extractCardHtml(htmlMissingNoise, 'ComfyUI');
    expect(tNoiseHtml).toContain('未安装');
    expect(tNoiseHtml).not.toContain('已就绪');
    expect(cNoiseHtml).toContain('未安装');
    expect(cNoiseHtml).not.toContain('激活异常');

    // Verify CTA click targets for every state and both tracks.
    expect(captureCtaTarget(activePlugins, 'training')).toBe('/p/vendor.train-live');
    expect(captureCtaTarget(activePlugins, 'comfyui')).toBe('/p/vendor.comfy-live');
    expect(captureCtaTarget(hiddenAndNoNavPlugins, 'training')).toBe('/plugins?group=training');
    expect(captureCtaTarget(hiddenAndNoNavPlugins, 'comfyui')).toBe('/plugins?group=comfyui');
    expect(captureCtaTarget(disabledAndErrorPlugins, 'training')).toBe('/plugins?group=training');
    expect(captureCtaTarget(disabledAndErrorPlugins, 'comfyui')).toBe('/plugins?group=comfyui');
    expect(captureCtaTarget(missingWithNoisePlugins, 'training')).toBe('/plugins?group=training');
    expect(captureCtaTarget(missingWithNoisePlugins, 'comfyui')).toBe('/plugins?group=comfyui');
  });
});
