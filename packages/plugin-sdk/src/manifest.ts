import { z } from 'zod';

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

export const PluginNavItemSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  path: z.string().startsWith('/'),
  icon: z.string().min(1),
  order: z.number().int().default(50),
  section: z.enum(['workspace', 'compute', 'assets', 'system']).default('workspace'),
});

export type PluginNavItem = z.infer<typeof PluginNavItemSchema>;

export const PluginManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,62}[a-z0-9]$/, '插件 ID 仅允许小写字母、数字、点与连字符'),
  name: z.string().min(1).max(80),
  version: z.string().min(1).max(32),
  apiVersion: z.literal('1'),
  category: z.enum([
    'compute-provider',
    'training-engine',
    'workload',
    'dataset',
    'utility',
  ]),
  description: z.string().max(400).default(''),
  author: z.string().max(80).optional(),
  entry: z.object({
    server: z.string().optional(),
    client: z.string().optional(),
  }),
  contributes: z
    .object({
      navItems: z.array(PluginNavItemSchema).default([]),
      topbarWidget: z.boolean().default(false),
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
});

export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export interface PluginDescriptor {
  manifest: PluginManifest;
  sourceType: 'builtin' | 'user';
  sourcePath: string;
  enabled: boolean;
  status: 'active' | 'disabled' | 'error';
  lastError: string | null;
  loadedAt: number | null;
}
