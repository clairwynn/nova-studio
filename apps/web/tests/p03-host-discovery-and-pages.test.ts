import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import {
  ACTIVE_RUN_STATUSES, TERMINAL_RUN_STATUSES,
  type PluginCategory, type PluginDescriptor, type PluginGroup, type PluginGroupSummary, type SidebarNavItem,
} from '@stelaxis/plugin-sdk';
import {
  SIDEBAR_GROUP_ORDER, isActiveRunStatus, resolveMainTracks, resolvePluginGroupsWithFallback,
  resolveSidebarGroups, summarizeDescription,
} from '../src/lib/hostDiscovery.js';
import { DashboardPage } from '../src/pages/DashboardPage.js';
import { PluginsPage } from '../src/pages/PluginsPage.js';
import { SettingsPage } from '../src/pages/SettingsPage.js';

interface PluginFixtureOpts {
  id: string;
  name: string;
  category: PluginCategory;
  group?: PluginGroup;
  status?: 'active' | 'disabled' | 'error';
  enabled?: boolean;
  description?: string;
  lastError?: string | null;
  navLabel?: string;
  navHidden?: boolean;
  navOrder?: number;
  withNav?: boolean;
}

function makePlugin(opts: PluginFixtureOpts): PluginDescriptor {
  const status = opts.status ?? 'active';
  const enabled = opts.enabled ?? status !== 'disabled';
  const navItems = opts.withNav === false ? [] : [{
    id: 'main',
    label: opts.navLabel ?? opts.name,
    description: opts.description ?? `${opts.name}页面`,
    path: `/p/${opts.id}`,
    icon: 'Puzzle',
    order: opts.navOrder ?? 10,
    section: 'workspace' as const,
    ...(opts.navHidden !== undefined ? { hiddenInSidebar: opts.navHidden } : {}),
  }];
  return {
    manifest: {
      id: opts.id,
      name: opts.name,
      version: '1.0.0',
      apiVersion: '2',
      category: opts.category,
      description: opts.description ?? `${opts.name}描述文本`,
      entry: { client: 'dist/client.mjs' },
      contributes: { ...(opts.group ? { group: opts.group } : {}), navItems, topbarWidget: false, settings: [] },
      permissions: [],
    },
    sourceType: 'builtin',
    sourcePath: `/fixtures/${opts.id}`,
    enabled,
    status,
    lastError: opts.lastError ?? null,
    loadedAt: status === 'active' ? 1700000000000 : null,
  };
}

function makeSixCustomPlugins(): PluginDescriptor[] {
  return [
    makePlugin({ id: 'acme.alpha-train', name: '炼丹工坊', category: 'workload', group: 'training', navLabel: '炼丹' }),
    makePlugin({ id: 'acme.beta-nodes', name: '节点画布', category: 'workload', group: 'comfyui', navLabel: 'ComfyUI' }),
    makePlugin({ id: 'acme.gamma-gpu', name: '算力节点', category: 'compute-provider', group: 'compute' }),
    makePlugin({ id: 'acme.delta-data', name: '语料管理', category: 'dataset', group: 'training', navOrder: 20 }),
    makePlugin({ id: 'acme.epsilon-store', name: '对象存储', category: 'storage', group: 'storage' }),
    makePlugin({ id: 'acme.zeta-auto', name: '队列编排', category: 'automation', group: 'automation' }),
  ];
}

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
}

function renderWithHost(node: React.ReactElement, initialEntry = '/', qc = makeQueryClient()): string {
  return renderToStaticMarkup(
    React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(MemoryRouter, { initialEntries: [initialEntry] }, node),
    ),
  );
}

describe('hostDiscovery dual main tracks and degradation matrix', () => {
  it('discovers both main tracks from arbitrary custom plugin IDs via group and category', () => {
    const plugins = makeSixCustomPlugins();
    const tracks = resolveMainTracks(plugins, undefined, undefined, {
      computeProviders: [{ id: 'acme.gamma-gpu', displayName: 'GPU' }],
      trainingEngines: [{ id: 'eng-1', displayName: 'LoRA' }],
      hasStorageProvider: true,
    });
    expect(tracks.map((t) => t.id)).toEqual(['training', 'comfyui']);
    expect(tracks[0]).toMatchObject({
      title: '训练', available: true, status: 'active', navPath: '/p/acme.alpha-train',
      fallbackPath: '/plugins?group=training', subtitle: '1 引擎 · 1 算力就绪', lastError: null,
    });
    expect(tracks[1]).toMatchObject({
      title: 'ComfyUI', available: true, status: 'active', navPath: '/p/acme.beta-nodes',
      fallbackPath: '/plugins?group=comfyui', subtitle: '算力与存储就绪', lastError: null,
    });
  });

  it('reports missing, disabled, and error degradations with filter fallback paths', () => {
    const missing = resolveMainTracks([]);
    expect(missing[0]).toMatchObject({ available: false, status: 'missing', navPath: null, fallbackPath: '/plugins?group=training' });
    expect(missing[1]).toMatchObject({ available: false, status: 'missing', navPath: null, fallbackPath: '/plugins?group=comfyui' });

    const datasetOnly = [makePlugin({ id: 'acme.only-ds', name: '数据集', category: 'dataset', group: 'training' })];
    expect(resolveMainTracks(datasetOnly)[0]).toMatchObject({ available: false, status: 'missing', navPath: null });

    const degraded = [
      makePlugin({ id: 'acme.t-off', name: '炼丹包', category: 'workload', group: 'training', status: 'disabled' }),
      makePlugin({
        id: 'acme.c-err', name: '节点包', category: 'workload', group: 'comfyui',
        status: 'error', enabled: true, lastError: '激活失败：这是一个用于验证截断的超长异常摘要文本',
      }),
    ];
    const res = resolveMainTracks(degraded);
    expect(res[0]).toMatchObject({ available: false, status: 'disabled', navPath: null, fallbackPath: '/plugins?group=training', pluginName: '炼丹包' });
    expect(res[1]).toMatchObject({ available: false, status: 'error', navPath: null, fallbackPath: '/plugins?group=comfyui', pluginName: '节点包' });
    expect(res[1]!.lastError).toBe('激活失败：这是一个用于验证截断的超长异常摘要文本');
    expect(Array.from(res[1]!.subtitle).length).toBeLessThanOrEqual(18);
  });

  it('prioritizes workload error, rejects non-workload main track nav, and handles partial capabilities', () => {
    const plugins = [
      makePlugin({ id: 'acme.w-err', name: '坏工作负载', category: 'workload', group: 'training', status: 'error', lastError: '崩溃' }),
      makePlugin({ id: 'acme.e-ok', name: '引擎页面', category: 'training-engine', group: 'training', status: 'active' }),
      makePlugin({ id: 'acme.c-eng', name: '画布引擎', category: 'training-engine', group: 'comfyui', status: 'active' }),
    ];
    const res = resolveMainTracks(plugins, undefined, undefined, { computeProviders: [], trainingEngines: [] });
    expect(res[0]).toMatchObject({ available: false, status: 'error', pluginName: '坏工作负载' });
    expect(res[1]).toMatchObject({ available: false, status: 'missing', navPath: null, fallbackPath: '/plugins?group=comfyui' });

    const withComfyWorkload = [
      ...plugins,
      makePlugin({ id: 'acme.c-wl', name: '画布工作负载', category: 'workload', group: 'comfyui', status: 'active' }),
    ];
    const res2 = resolveMainTracks(withComfyWorkload, undefined, undefined, { computeProviders: [], trainingEngines: [] });
    expect(res2[1]).toMatchObject({ available: true, status: 'active', navPath: '/p/acme.c-wl', subtitle: '未启用算力插件' });
  });
});

describe('resolveSidebarGroups, summarizeDescription, and group fallbacks', () => {
  it('groups into 6 strict buckets, excludes hiddenInSidebar and inactive plugins, and avoids empty groups', () => {
    const plugins = [
      ...makeSixCustomPlugins(),
      makePlugin({ id: 'acme.hidden', name: '隐藏工具', category: 'utility', group: 'system', navHidden: true }),
      makePlugin({ id: 'acme.visible-sys', name: '系统面板', category: 'utility', group: 'system' }),
      makePlugin({ id: 'acme.off-sys', name: '停用工具', category: 'utility', group: 'system', status: 'disabled' }),
    ];
    const backendNav: SidebarNavItem[] = [
      { id: 'n1', label: '隐藏工具', path: '/p/acme.hidden', icon: 'Puzzle', order: 1, section: 'system', pluginId: 'acme.hidden', group: 'system', category: 'utility' },
      { id: 'n2', label: '停用工具', path: '/p/acme.off-sys', icon: 'Puzzle', order: 2, section: 'system', pluginId: 'acme.off-sys', group: 'system', category: 'utility' },
      { id: 'n3', label: '系统面板', path: '/p/acme.visible-sys', icon: 'Puzzle', order: 3, section: 'system', pluginId: 'acme.visible-sys', group: 'system', category: 'utility' },
    ];
    const groups = resolveSidebarGroups(plugins);
    expect(groups.map((g) => g.id)).toEqual([...SIDEBAR_GROUP_ORDER]);
    expect(groups.find((g) => g.id === 'system')?.items.map((i) => i.pluginId)).toEqual(['acme.visible-sys']);

    const filteredByBackend = resolveSidebarGroups(plugins, backendNav);
    expect(filteredByBackend.map((g) => g.id)).toEqual(['system']);
    expect(filteredByBackend[0]!.items.map((i) => i.pluginId)).toEqual(['acme.visible-sys']);

    const allDisabled = plugins.map((p) => ({ ...p, status: 'disabled' as const, enabled: false }));
    expect(resolveSidebarGroups(allDisabled)).toEqual([]);
  });

  it('infers fallback groups when contributes.group is omitted', () => {
    const noGroup = [
      makePlugin({ id: 'acme.raw-gpu', name: '算力', category: 'compute-provider' }),
      makePlugin({ id: 'acme.raw-store', name: '存储', category: 'storage' }),
      makePlugin({ id: 'acme.raw-ds', name: '数据', category: 'dataset' }),
      makePlugin({ id: 'acme.raw-auto', name: '自动', category: 'automation' }),
      makePlugin({ id: 'acme.raw-util', name: '工具', category: 'utility' }),
    ];
    expect(resolveSidebarGroups(noGroup).map((g) => g.id)).toEqual(['training', 'storage', 'compute', 'automation', 'system']);
  });

  it('truncates summarizeDescription strictly to <= 18 code points preserving truncated and full', () => {
    expect(summarizeDescription('   ')).toEqual({ short: '', truncated: false, full: '' });
    const exact18 = '一二三四五六七八九十一二三四五六七八';
    expect(summarizeDescription(exact18, 18)).toEqual({ short: exact18, truncated: false, full: exact18 });

    const longText = '🚀用于测试中文与Emoji混排超长说明文字截断行为的句子，结尾多余';
    const res = summarizeDescription(longText, 18);
    expect(res.truncated).toBe(true);
    expect(res.full).toBe(longText);
    expect(Array.from(res.short).length).toBeLessThanOrEqual(18);
    expect(res.short.endsWith('…')).toBe(true);

    expect(summarizeDescription('abc', 1)).toEqual({ short: '…', truncated: true, full: 'abc' });
    expect(Array.from(summarizeDescription(longText, Number.NaN).short).length).toBeLessThanOrEqual(18);
  });

  it('preserves backend dependencies in resolvePluginGroupsWithFallback and computes fallback matrix', () => {
    const plugins = makeSixCustomPlugins();
    const backendTraining: PluginGroupSummary = {
      id: 'training',
      label: '后端炼丹',
      order: 30,
      totalCount: 2,
      activeCount: 2,
      pluginIds: ['acme.alpha-train', 'acme.delta-data'],
      plugins: plugins.slice(0, 1),
      dependencies: [{ group: 'compute', optional: false, satisfied: true, activeProviders: ['acme.custom-backend-gpu'] }],
    };
    const merged = resolvePluginGroupsWithFallback(plugins, [backendTraining]);
    expect(merged).toHaveLength(6);
    expect(merged.find((g) => g.id === 'training')?.dependencies).toEqual(backendTraining.dependencies);
    expect(merged.find((g) => g.id === 'comfyui')?.dependencies.every((d) => d.satisfied)).toBe(true);

    const onlyTraining = [plugins[0]!];
    const fb = resolvePluginGroupsWithFallback(onlyTraining);
    expect(fb.find((g) => g.id === 'training')?.dependencies.every((d) => !d.satisfied)).toBe(true);
    expect(fb.find((g) => g.id === 'automation')?.dependencies.find((d) => d.group === 'training')?.satisfied).toBe(true);
  });

  it('matches @stelaxis/plugin-sdk ACTIVE_RUN_STATUSES, TERMINAL_RUN_STATUSES, including paused and idle exactly', () => {
    for (const s of ACTIVE_RUN_STATUSES) expect(isActiveRunStatus(s), s).toBe(true);
    for (const s of TERMINAL_RUN_STATUSES) expect(isActiveRunStatus(s), s).toBe(false);
    expect(isActiveRunStatus('idle')).toBe(false);
    expect(isActiveRunStatus('paused')).toBe(false);
  });
});

describe('host pages SSR smoke checks', () => {
  it('renders DashboardPage with dual tracks, missing fallback CTA, and clean copy', () => {
    const qc = makeQueryClient();
    qc.setQueryData(['runs'], { runs: [] });
    qc.setQueryData(['capabilities'], { computeProviders: [], trainingEngines: [], hasDatasetProvider: false });
    const html = renderWithHost(React.createElement(DashboardPage, { plugins: [] }), '/', qc);
    expect(html).toContain('总控台');
    expect(html).toContain('训练');
    expect(html).toContain('ComfyUI');
    expect(html).toContain('tabular-nums');
    expect(html).not.toContain('纯云端算力编排与动态热插拔插件工作台');
  });

  it('renders PluginsPage with 6 group filters, ?group=training selection, dependency view, and short description', () => {
    const longDesc = '这是一段明显超过十八个字符限制的插件详细介绍文案用于验证截断';
    const plugins = [
      ...makeSixCustomPlugins(),
      makePlugin({ id: 'acme.sys-long', name: '扩展诊断', category: 'utility', group: 'system', description: longDesc }),
    ];
    const html = renderWithHost(
      React.createElement(PluginsPage, { plugins, onRefresh: () => {} }),
      '/plugins?group=training',
    );
    for (const label of ['全部', '训练', 'ComfyUI', '算力', '存储', '自动化', '系统']) {
      expect(html).toContain(label);
    }
    expect(html).toContain('炼丹工坊');
    expect(html).not.toContain('节点画布');
    expect(html).not.toContain('运行时动态热插拔架构');

    const sysHtml = renderWithHost(
      React.createElement(PluginsPage, { plugins, onRefresh: () => {} }),
      '/plugins?group=system',
    );
    expect(sysHtml).not.toContain(`>${longDesc}<`);
    expect(sysHtml).toContain('扩展诊断说明');
  });

  it('renders SettingsPage with clean title, environment check, and scope InfoTooltip', () => {
    const qc = makeQueryClient();
    qc.setQueryData(['settings'], {
      scopes: [
        {
          scope: 'core',
          title: '核心配置',
          description: '主机目录与凭据配置说明文本',
          fields: [{ key: 'outputDir', label: '输出目录', type: 'text', defaultValue: 'out' }],
          values: { outputDir: 'out' },
        },
      ],
    });
    const html = renderWithHost(React.createElement(SettingsPage), '/settings', qc);
    expect(html).toContain('系统设置');
    expect(html).toContain('环境自检');
    expect(html).toContain('核心配置说明');
    expect(html).not.toContain('所有路径与密钥仅保存于本机 SQLite');
  });
});
