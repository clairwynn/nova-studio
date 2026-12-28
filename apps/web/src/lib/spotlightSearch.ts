import { useEffect, useState } from 'react';
import type { ComputeOverview, DatasetRecord, PluginClientHandoff, PluginClientHost, PluginDescriptor, SidebarNavItem } from '@stelaxis/plugin-sdk';
import { resolveSidebarGroups, type CoreCapabilitiesSummary } from './hostDiscovery.js';

type Module = 'training' | 'dataset' | 'comfyui' | 'storage' | 'compute';
const SHORTCUT_MODULES: readonly Module[] = ['training', 'dataset', 'comfyui', 'storage', 'compute'];

export interface SpotlightDestination {
  plugin: PluginDescriptor;
  nav: SidebarNavItem;
  module: Module;
}

export interface SpotlightMatch {
  id: string;
  label: string;
  detail: string;
  terms: string;
  pluginIds: readonly string[];
  path: string;
  handoff: Omit<PluginClientHandoff, 'id'>;
}

interface TrainerCatalog {
  datasets: Array<Pick<DatasetRecord, 'id' | 'name'> & { providerId: string }>;
  profiles: Array<{ id: string; name: string; family?: string; engineId: string }>;
  engines: Array<{ id: string; displayName: string; recipes?: Array<{ id: string; name: string }> }>;
}

function moduleFor(nav: SidebarNavItem): Module | undefined {
  if (nav.category === 'workload' && (nav.group === 'training' || nav.group === 'comfyui')) return nav.group;
  if (nav.category === 'dataset') return 'dataset';
  if (nav.category === 'storage') return 'storage';
  if (nav.category === 'compute-provider' || nav.category === 'automation') return 'compute';
  return undefined;
}

export function spotlightDestinations(plugins: readonly PluginDescriptor[], navigation?: readonly SidebarNavItem[]): SpotlightDestination[] {
  const descriptors = new Map(plugins.map((plugin) => [plugin.manifest.id, plugin]));
  const destinations = new Map<string, SpotlightDestination>();
  const navs = resolveSidebarGroups(plugins, navigation).flatMap((group) => group.items);
  for (const nav of navs) {
    const plugin = descriptors.get(nav.pluginId);
    const module = moduleFor(nav);
    if (module && plugin?.manifest.entry?.client && !destinations.has(nav.pluginId)) {
      destinations.set(nav.pluginId, { plugin, nav, module });
    }
  }
  return [...destinations.values()].sort((a, b) => a.nav.order - b.nav.order || a.nav.pluginId.localeCompare(b.nav.pluginId));
}

export function shortcutDestination(destinations: readonly SpotlightDestination[], key: string): SpotlightDestination | undefined {
  const module = SHORTCUT_MODULES[Number(key) - 2];
  if (!module) return undefined;
  const matches = destinations.filter(item => item.module === module);
  return matches.find(item => item.plugin.sourceType === 'builtin' && item.nav.category !== 'automation')
    ?? matches.find(item => item.plugin.sourceType === 'builtin') ?? matches[0];
}

export function matchesSpotlight(query: string, ...parts: string[]): boolean {
  const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase();
  const text = normalize(parts.join(' '));
  return normalize(query).trim().split(/\s+/).every((term) => text.includes(term));
}

function match(
  kind: string, keys: readonly string[], label: string, detail: string, terms: string,
  pluginIds: string[], target: SpotlightDestination, payload: Record<string, unknown>,
): SpotlightMatch {
  return { id: JSON.stringify([kind, target.nav.pluginId, ...keys]), label, detail, terms, pluginIds, path: target.nav.path, handoff: { kind, payload } };
}

function datasetHit(item: Pick<DatasetRecord, 'id' | 'name'>, providerId: string, target: SpotlightDestination, sourcePlugin?: string): SpotlightMatch {
  const { id, name } = item;
  const targetId = target.nav.pluginId;
  const pluginIds = sourcePlugin && sourcePlugin !== targetId ? [sourcePlugin, targetId] : [targetId];
  return match('spotlight.dataset', [providerId, id], name, `数据集 · ${id} · ${providerId}`, '', pluginIds, target, { datasetId: id, providerId });
}

function apiPath(destination: SpotlightDestination, route: string): string {
  return `/api/plugins/${encodeURIComponent(destination.nav.pluginId)}${route}`;
}

type ReadSource = (signal: AbortSignal) => Promise<SpotlightMatch[]>;

function declaredSources(host: PluginClientHost, destinations: readonly SpotlightDestination[], plugins: readonly PluginDescriptor[]): ReadSource[] {
  const live = destinations.filter(({ nav }) => host.isPluginActive?.(nav.pluginId) !== false);
  const datasetSources = live.filter((source) => source.module === 'dataset' && source.plugin.manifest.contributes.spotlight?.datasetList);
  const reads: ReadSource[] = [];
  let registry: Promise<CoreCapabilitiesSummary> | undefined;
  const capabilities = (signal: AbortSignal) => registry ??= host.fetchJson<CoreCapabilitiesSummary>('/api/core/capabilities', { signal });
  for (const target of live) {
    const pluginId = target.nav.pluginId;
    const declared = target.plugin.manifest.contributes.spotlight;
    if (target.module === 'dataset' && declared?.datasetList) {
      const route = declared.datasetList;
      reads.push(async (signal) => {
        if (!(await capabilities(signal)).datasetProviders?.some((provider) => provider.id === pluginId)) return [];
        const result = await host.fetchJson<{ datasets: Array<Pick<DatasetRecord, 'id' | 'name'>> }>(apiPath(target, route), { signal });
        return result.datasets.map((row) => datasetHit(row, pluginId, target));
      });
    }
    if (target.module === 'training' && declared?.trainingCatalog) {
      const route = declared.trainingCatalog;
      reads.push(async (signal) => {
        const catalog = await host.fetchJson<TrainerCatalog>(apiPath(target, route), { signal });
        const profiles = catalog.profiles ?? [];
        const recipes = catalog.engines.flatMap((engine) => (engine.recipes ?? [])
          .filter((recipe) => !profiles.some((profile) => profile.engineId === engine.id && profile.id === recipe.id))
          .map((recipe) => ({ ...recipe, family: '', engineId: engine.id })));
        const profileMatches = [...profiles, ...recipes].map((profile) => {
          const knownEngine = plugins.find((plugin) => plugin.manifest.id === profile.engineId);
          const ids = knownEngine ? [pluginId, profile.engineId] : [pluginId];
          const displayName = catalog.engines.find((engine) => engine.id === profile.engineId)?.displayName
            || knownEngine?.manifest.name || profile.engineId;
          const duplicateName = catalog.engines.some((engine) => engine.id !== profile.engineId && engine.displayName === displayName);
          const engineLabel = duplicateName ? displayName + '（' + profile.engineId + '）' : displayName;
          return match('spotlight.profile', [profile.engineId, profile.id], profile.name, `模型画像 · ${engineLabel} · ${profile.id}`,
            `Profile ${displayName} ${profile.family ?? ''}`, ids, target, { engineId: profile.engineId, profileId: profile.id });
        });
        const datasetMatches = (catalog.datasets ?? [])
          .filter((row) => !datasetSources.some((source) => source.nav.pluginId === row.providerId))
          .map((row) => datasetHit(row, row.providerId, target, plugins.find((plugin) => plugin.manifest.id === row.providerId)?.manifest.id));
        return [...profileMatches, ...datasetMatches];
      });
    }
    if (target.module === 'compute' && declared?.accountOverview) {
      const route = declared.accountOverview;
      reads.push(async (signal) => {
        if (!(await capabilities(signal)).computeProviders?.some((provider) => provider.id === pluginId)) return [];
        const overview = await host.fetchJson<Pick<ComputeOverview, 'accounts'>>(apiPath(target, route), { signal });
        return overview.accounts.filter((account) => !account.active).map((account) => match(
          'spotlight.account', [account.id], account.label || account.email || account.id, `切换算力账号 · ${account.id}`,
          account.email ?? '', [pluginId], target, { accountId: account.id },
        ));
      });
    }
  }
  return reads;
}

function historySources(host: PluginClientHost, destinations: readonly SpotlightDestination[], query: string): ReadSource[] {
  return destinations.filter(({ module, plugin }) => module === 'training' && plugin.manifest.contributes.spotlight?.trainingCatalog)
    .map((target) => async (signal) => {
      const pluginId = target.nav.pluginId;
      if (host.isPluginActive?.(pluginId) === false) return [];
      const args = new URLSearchParams({ pluginId, q: query, limit: '30' });
      const result = await host.fetchJson<{ runs: Array<{ id: string; title: string }> }>(`/api/ui/run-search?${args}`, { signal });
      return result.runs.map((run) => match('spotlight.run', [run.id], run.title, `训练历史 · ${run.id}`, '任务 运行',
        [pluginId], target, { runId: run.id }));
    });
}

interface SearchState { key: string; matches: SpotlightMatch[]; pending: number; errors: number }

function useSearchBatch(key: string, enabled: boolean, read: () => ReadSource[], delay = 0) {
  const [state, setState] = useState<SearchState | null>(null);
  useEffect(() => {
    if (!enabled) { setState(null); return; }
    const controller = new AbortController();
    const sources = read();
    setState({ key, matches: [], pending: sources.length, errors: 0 });
    const complete = (matches: SpotlightMatch[], failed: boolean) => {
      if (controller.signal.aborted) return;
      setState((current) => current?.key === key ? {
        key, matches: [...current.matches, ...matches], pending: current.pending - 1, errors: current.errors + Number(failed),
      } : current);
    };
    const start = () => {
      for (const source of sources) void source(controller.signal).then((data) => complete(data, false), () => complete([], true));
    };
    const timer = delay ? setTimeout(start, delay) : undefined;
    if (!delay) start();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [enabled, key, delay]);
  return enabled && state?.key === key ? state : null;
}

export function useSpotlightSearch(
  host: PluginClientHost | undefined, open: boolean, query: string, plugins: readonly PluginDescriptor[],
  destinations: readonly SpotlightDestination[],
) {
  const [generation, setGeneration] = useState(0);
  const [historyGeneration, setHistoryGeneration] = useState(0);
  const text = query.trim();
  const enabled = Boolean(open && text && host);
  const activation = plugins.filter((plugin) => plugin.enabled && plugin.status === 'active').map((plugin) => [plugin.manifest.id, plugin.loadedAt]);
  const key = JSON.stringify([activation, destinations.map((item) => [item.nav.pluginId, item.nav.path])]);

  useEffect(() => {
    if (!host || !enabled) return;
    let refreshCatalog: ReturnType<typeof setTimeout> | undefined;
    let refreshHistory: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = host.subscribe((event) => {
      if (event.type === 'dataset.changed' || event.type === 'compute.changed') {
        clearTimeout(refreshCatalog);
        refreshCatalog = setTimeout(() => setGeneration((current) => current + 1), 150);
      } else if (event.type === 'run.updated') {
        clearTimeout(refreshHistory);
        refreshHistory = setTimeout(() => setHistoryGeneration((current) => current + 1), 150);
      }
    });
    return () => { clearTimeout(refreshCatalog); clearTimeout(refreshHistory); unsubscribe(); };
  }, [host, enabled]);

  const entities = useSearchBatch(JSON.stringify([key, generation]), enabled, () => host ? declaredSources(host, destinations, plugins) : []);
  const history = useSearchBatch(JSON.stringify([key, historyGeneration, text]), enabled, () => host ? historySources(host, destinations, text) : [], 120);
  return {
    matches: [...(entities?.matches ?? []), ...(history?.matches ?? [])],
    loading: enabled && (!entities || !history || entities.pending + history.pending > 0),
    failed: Boolean(entities?.errors || history?.errors),
    retry: () => {
      setGeneration((current) => current + 1);
      setHistoryGeneration((current) => current + 1);
    },
  };
}
