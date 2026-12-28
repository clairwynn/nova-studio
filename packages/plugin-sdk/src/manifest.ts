import { z } from 'zod';

export const PluginActionOptionsSchema = z.object({ force: z.boolean().optional() }).strict();

export const SettingsFieldSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  type: z.enum(['text', 'textarea', 'password', 'number', 'boolean', 'select', 'path', 'folder']),
  defaultValue: z.union([z.string(), z.number(), z.boolean()]).optional(),
  placeholder: z.string().optional(),
  secret: z.boolean().optional(),
  options: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
});

export type SettingsField = z.infer<typeof SettingsFieldSchema>;

export const PluginApiVersionSchema = z.enum(['1', '2', '3']);
export type PluginApiVersion = z.infer<typeof PluginApiVersionSchema>;

export const PluginCategorySchema = z.enum([
  'compute-provider',
  'training-engine',
  'workload',
  'dataset',
  'storage',
  'automation',
  'utility',
]);
export type PluginCategory = z.infer<typeof PluginCategorySchema>;

export const PluginGroupSchema = z.enum([
  'compute',
  'storage',
  'training',
  'comfyui',
  'automation',
  'system',
]);
export type PluginGroup = z.infer<typeof PluginGroupSchema>;

export const PluginNavItemSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  path: z.string().startsWith('/'),
  icon: z.string().min(1),
  order: z.number().int().default(50),
  section: z.enum(['workspace', 'compute', 'assets', 'system']).default('workspace'),
  hiddenInSidebar: z.boolean().optional(),
});

export type PluginNavItem = z.infer<typeof PluginNavItemSchema>;

export const RESERVED_PLUGIN_IDS: ReadonlySet<string> = new Set([
  'core',
  'system',
  'plugins',
  'runs',
  'events',
  'health',
  'capabilities',
]);

const SafeRelativeEntrySchema = z
  .string()
  .min(1)
  .refine(
    (v) =>
      !v.includes('\0') &&
      !v.startsWith('/') &&
      !v.startsWith('\\') &&
      !/^[a-zA-Z]:/.test(v) &&
      !v.split(/[\\/]/).includes('..'),
    '插件入口路径必须为插件目录内的相对安全路径',
  );

const SpotlightReadPathSchema = z.string().max(100).regex(/^\/(?:[a-z0-9][a-z0-9._-]*)(?:\/[a-z0-9][a-z0-9._-]*)*$/u);

const SpotlightContributionsSchema = z.object({
  datasetList: SpotlightReadPathSchema.optional(),
  trainingCatalog: SpotlightReadPathSchema.optional(),
  accountOverview: SpotlightReadPathSchema.optional(),
  launch: z.boolean().optional(),
});

export const PluginManifestSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,62}[a-z0-9]$/, '插件 ID 仅允许小写字母、数字、点与连字符'),
    name: z.string().min(1).max(80),
    version: z.string().min(1).max(32),
    apiVersion: PluginApiVersionSchema.default('1'),
    category: PluginCategorySchema,
    description: z.string().max(400).default(''),
    author: z.string().max(80).optional(),
    settingsSchemaVersion: z.number().int().positive().optional(),
    entry: z.object({
      server: SafeRelativeEntrySchema.optional(),
      client: SafeRelativeEntrySchema.optional(),
    }),
    contributes: z
      .object({
        group: PluginGroupSchema.optional(),
        privateSettings: z.boolean().optional(),
        navItems: z.array(PluginNavItemSchema).default([]),
        topbarWidget: z.boolean().default(false),
        spotlight: SpotlightContributionsSchema.optional(),
        settings: z.array(SettingsFieldSchema).default([]),
      })
      .default({}),
    permissions: z
      .array(
        z.enum([
          'process.exec',
          'wsl',
          'network.local',
          'network.remote',
          'fs.datasets',
          'fs.output',
          'fs.external',
        ]),
      )
      .default([]),
  })
  .superRefine((data, ctx) => {
    if (RESERVED_PLUGIN_IDS.has(data.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['id'],
        message: `插件 ID「${data.id}」为系统保留关键字，禁止使用`,
      });
    }
    const prefix = `/p/${data.id}`;
    const navIds = new Set<string>();
    const navPaths = new Set<string>();
    data.contributes.navItems.forEach((nav, idx) => {
      if (nav.path !== prefix && !nav.path.startsWith(`${prefix}/`)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['contributes', 'navItems', idx, 'path'],
          message: `导航路径必须以 ${prefix} 开头`,
        });
      }
      if (navIds.has(nav.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['contributes', 'navItems', idx, 'id'],
          message: `导航项 ID「${nav.id}」重复`,
        });
      }
      navIds.add(nav.id);
      if (navPaths.has(nav.path)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['contributes', 'navItems', idx, 'path'],
          message: `导航路径「${nav.path}」重复`,
        });
      }
      navPaths.add(nav.path);
    });
    const settingKeys = new Set<string>();
    data.contributes.settings.forEach((field, idx) => {
      if (settingKeys.has(field.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['contributes', 'settings', idx, 'key'],
          message: `设置字段 key「${field.key}」重复`,
        });
      }
      settingKeys.add(field.key);
    });
    if ((data.contributes.navItems.length > 0 || data.contributes.topbarWidget || data.contributes.spotlight) && !data.entry.client) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['entry', 'client'],
        message: '声明了导航项或顶栏挂件时，必须提供 entry.client 前端入口',
      });
    }
    const spotlight = data.contributes.spotlight;
    if ((spotlight?.datasetList || spotlight?.trainingCatalog || spotlight?.accountOverview) && !data.entry.server) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['entry', 'server'],
        message: 'Spotlight 查询需要插件服务入口',
      });
    }
  });

export type PluginManifest = z.infer<typeof PluginManifestSchema>;
export type PluginManifestInput = z.input<typeof PluginManifestSchema>;

export interface PluginDescriptor {
  manifest: PluginManifest;
  sourceType: 'builtin' | 'user';
  sourcePath: string;
  enabled: boolean;
  status: 'active' | 'disabled' | 'error';
  lastError: string | null;
  loadedAt: number | null;
}
