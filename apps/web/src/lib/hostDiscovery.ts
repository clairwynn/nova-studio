import type {
  PluginCategory, PluginDescriptor, PluginGroup,
  PluginGroupSummary, PluginManifest, RunStatus, SidebarNavItem,
} from '@stelaxis/plugin-sdk';

export interface PluginCompatibility {
  api: 'native-v3' | 'native-v2' | 'compat-v1';
  settings: 'unknown' | 'current' | 'migration-pending' | 'newer-settings';
}

export interface PluginsApiResponse {
  plugins: PluginDescriptor[];
  groups?: PluginGroupSummary[];
  navigation?: SidebarNavItem[];
  compatibility?: Readonly<Record<string, PluginCompatibility>>;
}

export interface CoreCapabilitiesSummary {
  computeProviders?: readonly { id: string; displayName: string }[];
  trainingEngines?: readonly { id: string; displayName: string }[];
  datasetProviders?: readonly { id: string }[];
  storageProviders?: readonly { id: string; displayName: string }[];
  workflowPorts?: readonly { id: string }[];
  hasDatasetProvider?: boolean;
  hasStorageProvider?: boolean;
  hasWorkflowPort?: boolean;
}

export interface SidebarNavGroup { id: PluginGroup; label: string; items: SidebarNavItem[]; }
export type MainTrackId = 'training' | 'comfyui';
export type MainTrackStatus = 'active' | 'hidden' | 'no-nav' | 'disabled' | 'error' | 'missing';

export interface MainTrackEntry {
  id: MainTrackId;
  title: '训练' | 'ComfyUI';
  subtitle: string;
  available: boolean;
  status: MainTrackStatus;
  navPath: string | null;
  fallbackPath: '/plugins?group=training' | '/plugins?group=comfyui';
  pluginName?: string;
  lastError?: string | null;
}

export interface SummarizedDescription { short: string; truncated: boolean; full: string; }

const LABELS: Record<PluginGroup, string> = {
  training: '训练', comfyui: 'ComfyUI', storage: '存储',
  compute: '算力', automation: '自动化', system: '系统',
};
const S_LABELS: Record<PluginGroup, string> = { ...LABELS, storage: '模型与存储' };
const ORDER = Object.keys(LABELS) as PluginGroup[];
const DEPS: Partial<Record<PluginGroup, readonly PluginGroup[]>> = {
  training: ['compute', 'storage', 'automation'],
  comfyui: ['compute', 'storage'],
  automation: ['compute', 'training'],
};
const CAT: Partial<Record<PluginCategory, PluginGroup>> = {
  'compute-provider': 'compute', dataset: 'training', 'training-engine': 'training',
};

const isActive = (p: PluginDescriptor) => p.status === 'active' && p.enabled !== false;
const navOf = (p: PluginDescriptor) => p.manifest.contributes?.navItems ?? [];
const groupOf = (m: PluginManifest): PluginGroup =>
  [m.contributes?.group, CAT[m.category], m.category].find((g): g is PluginGroup => ORDER.includes(g as PluginGroup)) ?? 'system';
const sumDesc = (text: string | undefined = '', maxChars = 18): SummarizedDescription => {
  const full = text.replace(/\s+/g, ' ').trim();
  const limit = maxChars * 0 === 0 ? (maxChars > 1 ? maxChars - (maxChars % 1) : 1) : 18;
  const cleaned = full.replace(/^[\s·:：-]+/, '') || full;
  const chars = [...cleaned];
  const truncated = chars.length > limit;
  const raw = chars.slice(0, limit - 1).join('');
  return { short: truncated ? `${raw.replace(/[\s，,、。；;·:：-]+$/, '') || raw}…` : cleaned, truncated, full };
};
const getVisibleNavs = (plugins: readonly PluginDescriptor[], navigation?: readonly SidebarNavItem[]): SidebarNavItem[] => {
  const active = plugins.filter(isActive);
  return (navigation ?? active.flatMap((p) =>
    navOf(p).map((n) => ({ ...n, pluginId: p.manifest.id, group: groupOf(p.manifest), category: p.manifest.category })),
  ))
    .filter((nav) => !nav.hiddenInSidebar && active.some((p) => p.manifest.id === nav.pluginId
      && !navOf(p).some((n) => n.hiddenInSidebar && (n.id === nav.id || n.path === nav.path))))
    .map((n) => ({ ...n, group: ORDER.includes(n.group) ? n.group : 'system' }))
    .sort((a, b) => a.order - b.order || a.pluginId.localeCompare(b.pluginId) || a.id.localeCompare(b.id));
};

export const PLUGIN_GROUP_LABELS = LABELS;
export const SIDEBAR_GROUP_LABELS = S_LABELS;
export const SIDEBAR_GROUP_ORDER: readonly PluginGroup[] = ORDER;
export const PLUGIN_FILTER_GROUP_ORDER: readonly PluginGroup[] = ['training', 'comfyui', 'compute', 'storage', 'automation', 'system'];
// Keep the browser independent of the SDK's Zod runtime and check every SDK state at compile time.
const ACTIVE_STATES: Record<RunStatus, boolean> = {
  idle: false, preflight: true, downloading: true, grabbing: true, mounting: true, awaiting_auth: true,
  uploading: true, installing: true, running: true, paused: false, finishing: true, cancelling: true,
  completed: false, stopped: false, failed: false,
};
export const isActiveRunStatus = (s: RunStatus): boolean => ACTIVE_STATES[s] === true;
export const resolvePluginGroupFallback = groupOf;
export const summarizeDescription = sumDesc;

export const resolvePluginGroupsWithFallback = (
  plugins: readonly PluginDescriptor[], groups?: readonly PluginGroupSummary[],
): PluginGroupSummary[] => {
  const by = (id: PluginGroup) => plugins.filter((p) => groupOf(p.manifest) === id)
    .sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
  return (['compute', 'storage', 'training', 'comfyui', 'automation', 'system'] as const).map((id, i) => {
    const list = by(id);
    return groups?.find((g) => g.id === id) ?? {
      id, label: S_LABELS[id], order: (i + 1) * 10,
      totalCount: list.length, activeCount: list.filter(isActive).length,
      pluginIds: list.map((p) => p.manifest.id), plugins: list,
      dependencies: (DEPS[id] ?? []).map((group) => {
        const activeProviders = by(group).filter(isActive).map((p) => p.manifest.id);
        return { group, optional: true, satisfied: Boolean(activeProviders.length), activeProviders };
      }),
    };
  }).sort((a, b) => a.order - b.order);
};

export const resolveSidebarGroups = (
  plugins: readonly PluginDescriptor[], navigation?: readonly SidebarNavItem[],
): SidebarNavGroup[] => {
  const navs = getVisibleNavs(plugins, navigation);
  return ORDER.map((id) => ({ id, label: S_LABELS[id], items: navs.filter((n) => n.group === id) })).filter((g) => g.items.length);
};

export const resolveMainTracks = (
  plugins: readonly PluginDescriptor[], groups?: readonly PluginGroupSummary[],
  navigation?: readonly SidebarNavItem[], cap?: CoreCapabilitiesSummary | null,
): MainTrackEntry[] => {
  const navs = getVisibleNavs(plugins, navigation);
  const c = cap?.computeProviders?.length;
  const e = cap?.trainingEngines?.length;
  return (['training', 'comfyui'] as const).map((id) => {
    const wls = (groups?.find((g) => g.id === id)?.plugins ?? plugins.filter((p) => groupOf(p.manifest) === id))
      .filter((p) => p.manifest.category === 'workload');
    const act = wls.filter(isActive);
    const ent = act.filter((p) => !p.manifest.entry || p.manifest.entry.client);
    const nav = navs.find((n) => n.group === id && n.category === 'workload' && n.path && ent.some((p) => p.manifest.id === n.pluginId));
    const owner = nav && ent.find((p) => p.manifest.id === nav.pluginId);
    const err = wls.find((p) => p.status === 'error');
    const hid = ent.find((p) => (navOf(p).length && !navOf(p).some((n) => !n.hiddenInSidebar))
      || navigation?.some((n) => n.pluginId === p.manifest.id && n.hiddenInSidebar));
    const [status, subtitle, p]: [MainTrackStatus, string, PluginDescriptor?] = nav
      ? ['active', cap
          ? (id === 'comfyui'
            ? (c ? `${cap.hasStorageProvider || cap.storageProviders?.length ? '算力与存储' : `${c} 算力`}就绪` : '未启用算力插件')
            : (e ? `${e} 引擎${c ? ` · ${c} 算力` : ''}就绪` : `未启用${c ? '训练引擎' : '算力与引擎'}`))
          : sumDesc(nav.description || owner!.manifest.description || `云端${LABELS[id]}`).short, owner]
      : err ? ['error', sumDesc(err.lastError || '激活异常').short, err]
      : hid ? ['hidden', '主入口已隐藏', hid]
      : act[0] ? ['no-nav', '未声明入口导航', act[0]]
      : wls[0] ? ['disabled', '未启用', wls[0]]
      : ['missing', `未安装${LABELS[id]}插件`];
    return {
      id, title: id === 'training' ? '训练' : 'ComfyUI',
      subtitle, available: Boolean(nav), status, navPath: nav?.path ?? null,
      fallbackPath: `/plugins?group=${id}`,
      ...(p && { pluginName: p.manifest.name }),
      lastError: !nav && err ? (err.lastError ?? null) : null,
    };
  });
};

export function resolveLibraryEntry(plugins: readonly PluginDescriptor[], navigation?: readonly SidebarNavItem[]) {
  const candidates = plugins.filter(p => p.manifest.category === 'dataset' && p.manifest.entry?.client
    && navOf(p).some(n => !n.hiddenInSidebar));
  const dataNav = getVisibleNavs(plugins,navigation).find(n => n.category === 'dataset'
    && candidates.some(p => n.pluginId === p.manifest.id));
  const datasets = candidates.find(p => p.manifest.id === dataNav?.pluginId) ?? candidates[0];
  return { datasets, dataNav };
}
