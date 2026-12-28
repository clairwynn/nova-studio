import type {
  PluginCategory,
  PluginDescriptor,
  PluginGroup,
  PluginGroupDependencySummary,
  PluginGroupSummary,
  PluginManifest,
  SidebarNavItem,
} from '@stelaxis/plugin-sdk';

export interface PluginGroupDefinition {
  readonly id: PluginGroup;
  readonly label: string;
  readonly order: number;
  readonly optionalDependencies: readonly PluginGroup[];
}

export const PLUGIN_GROUP_DEFINITIONS: readonly PluginGroupDefinition[] = Object.freeze([
  Object.freeze({
    id: 'compute' as const,
    label: '算力池',
    order: 10,
    optionalDependencies: Object.freeze([]),
  }),
  Object.freeze({
    id: 'storage' as const,
    label: '模型与存储',
    order: 20,
    optionalDependencies: Object.freeze([]),
  }),
  Object.freeze({
    id: 'training' as const,
    label: '训练',
    order: 30,
    optionalDependencies: Object.freeze(['compute', 'storage', 'automation'] as const),
  }),
  Object.freeze({
    id: 'comfyui' as const,
    label: 'ComfyUI 主线',
    order: 40,
    optionalDependencies: Object.freeze(['compute', 'storage'] as const),
  }),
  Object.freeze({
    id: 'automation' as const,
    label: '自动化',
    order: 50,
    optionalDependencies: Object.freeze(['compute', 'training'] as const),
  }),
  Object.freeze({
    id: 'system' as const,
    label: '系统与扩展',
    order: 60,
    optionalDependencies: Object.freeze([]),
  }),
]);

const GROUP_DEFINITION_MAP: ReadonlyMap<PluginGroup, PluginGroupDefinition> = new Map(
  PLUGIN_GROUP_DEFINITIONS.map((def) => [def.id, def]),
);

const CATEGORY_TO_DEFAULT_GROUP: Readonly<Record<PluginCategory, PluginGroup>> = Object.freeze({
  'compute-provider': 'compute',
  storage: 'storage',
  dataset: 'training',
  'training-engine': 'training',
  automation: 'automation',
  utility: 'system',
  workload: 'system',
});

/**
 * 解析插件所属集合分组：
 * - 若清单显式声明 `contributes.group`，直接使用声明值（区分 training 与 comfyui 两个 workload）；
 * - 兼容未声明 `contributes.group` 的旧 v1 清单，按 `category` 映射；未声明分组的 `workload` 归入 `system`，绝不猜测主线。
 */
export function resolvePluginGroup(manifest: PluginManifest): PluginGroup {
  const declared = manifest.contributes.group;
  if (declared !== undefined && GROUP_DEFINITION_MAP.has(declared)) {
    return declared;
  }
  return CATEGORY_TO_DEFAULT_GROUP[manifest.category] ?? 'system';
}

/**
 * 构建确定性有序的插件集合分组视图（含停用/异常及 hiddenInSidebar 插件完整详情）。
 */
export function buildPluginGroupsView(descriptors: PluginDescriptor[]): PluginGroupSummary[] {
  const buckets = new Map<PluginGroup, PluginDescriptor[]>();
  const activeIdsByGroup = new Map<PluginGroup, string[]>();

  for (const def of PLUGIN_GROUP_DEFINITIONS) {
    buckets.set(def.id, []);
    activeIdsByGroup.set(def.id, []);
  }

  for (const descriptor of descriptors) {
    const group = resolvePluginGroup(descriptor.manifest);
    const list = buckets.get(group);
    if (list) {
      list.push({ ...descriptor });
    }
  }

  for (const def of PLUGIN_GROUP_DEFINITIONS) {
    const list = buckets.get(def.id) ?? [];
    list.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
    activeIdsByGroup.set(
      def.id,
      list.filter((d) => d.status === 'active').map((d) => d.manifest.id),
    );
  }

  const orderedDefs = [...PLUGIN_GROUP_DEFINITIONS].sort((a, b) => a.order - b.order);

  return orderedDefs.map((def): PluginGroupSummary => {
    const plugins = buckets.get(def.id) ?? [];
    const activeIds = activeIdsByGroup.get(def.id) ?? [];
    const dependencies: PluginGroupDependencySummary[] = def.optionalDependencies.map((depGroup) => {
      const activeProviders = [...(activeIdsByGroup.get(depGroup) ?? [])];
      return {
        group: depGroup,
        optional: true,
        satisfied: activeProviders.length > 0,
        activeProviders,
      };
    });

    return {
      id: def.id,
      label: def.label,
      order: def.order,
      totalCount: plugins.length,
      activeCount: activeIds.length,
      pluginIds: plugins.map((p) => p.manifest.id),
      plugins,
      dependencies,
    };
  });
}

/**
 * 构建确定性有序的侧边栏导航列表：
 * - 仅纳入 `status === 'active'` 的插件；
 * - 严格剔除 `nav.hiddenInSidebar === true` 的导航项（不修改原始清单对象）。
 */
export function buildSidebarNavigation(descriptors: PluginDescriptor[]): SidebarNavItem[] {
  const items: SidebarNavItem[] = [];

  for (const descriptor of descriptors) {
    if (descriptor.status !== 'active') continue;
    const group = resolvePluginGroup(descriptor.manifest);
    const category = descriptor.manifest.category;
    const pluginId = descriptor.manifest.id;

    for (const nav of descriptor.manifest.contributes.navItems) {
      if (nav.hiddenInSidebar === true) continue;
      items.push({
        id: nav.id,
        label: nav.label,
        ...(nav.description !== undefined ? { description: nav.description } : {}),
        path: nav.path,
        icon: nav.icon,
        order: nav.order,
        section: nav.section,
        ...(nav.hiddenInSidebar !== undefined ? { hiddenInSidebar: nav.hiddenInSidebar } : {}),
        pluginId,
        group,
        category,
      });
    }
  }

  items.sort(
    (a, b) => a.order - b.order || a.pluginId.localeCompare(b.pluginId) || a.id.localeCompare(b.id),
  );

  return items;
}
