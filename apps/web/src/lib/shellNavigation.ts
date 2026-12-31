import type { PluginCategory, PluginDescriptor, PluginGroup, PluginManifest, SidebarNavItem } from '@stelaxis/plugin-sdk';

export interface SidebarNavGroup { id: PluginGroup; label: string; items: SidebarNavItem[]; }

const LABELS: Record<PluginGroup, string> = {
  training: '训练', comfyui: 'ComfyUI', storage: '存储',
  compute: '算力', automation: '自动化', system: '系统',
};
const S_LABELS: Record<PluginGroup, string> = { ...LABELS, storage: '模型与存储' };
const ORDER = Object.keys(LABELS) as PluginGroup[];
const CAT: Partial<Record<PluginCategory, PluginGroup>> = {
  'compute-provider': 'compute', dataset: 'training', 'training-engine': 'training',
};

const isActive = (p: PluginDescriptor) => p.status === 'active' && p.enabled !== false;
const navOf = (p: PluginDescriptor) => p.manifest.contributes?.navItems ?? [];
const groupOf = (m: PluginManifest): PluginGroup =>
  [m.contributes?.group, CAT[m.category], m.category].find((g): g is PluginGroup => ORDER.includes(g as PluginGroup)) ?? 'system';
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

export const resolveSidebarGroups = (
  plugins: readonly PluginDescriptor[], navigation?: readonly SidebarNavItem[],
): SidebarNavGroup[] => {
  const navs = getVisibleNavs(plugins, navigation);
  return ORDER.map((id) => ({ id, label: S_LABELS[id], items: navs.filter((n) => n.group === id) })).filter((g) => g.items.length);
};

type Module = 'training' | 'dataset' | 'comfyui' | 'storage' | 'compute';
const SHORTCUT_MODULES: readonly Module[] = ['training', 'dataset', 'comfyui', 'storage', 'compute'];

export interface SpotlightDestination {
  plugin: PluginDescriptor;
  nav: SidebarNavItem;
  module: Module;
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


export { LABELS, ORDER, S_LABELS, isActive, navOf, groupOf, getVisibleNavs };
