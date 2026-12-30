import fs from 'node:fs';
import path from 'node:path';
import type { Disposable, PluginDescriptor, PluginManifest, PluginRouteDefinition, PluginServerModule } from '@stelaxis/plugin-sdk';
import type { snapshotExternalServerRoot } from './pluginRuntimePath.js';

export type RuntimeSnapshot = Awaited<ReturnType<typeof snapshotExternalServerRoot>>;

export interface PreviousActivation {
  module: PluginServerModule | null;
  snapshot?: RuntimeSnapshot;
}

export interface LoadedPluginEntry {
  descriptor: PluginDescriptor;
  module: PluginServerModule | null;
  subscriptions: Disposable[];
  routes: PluginRouteDefinition[];
  cancelScope?: () => void;
  routeScope?: AbortController;
  snapshot?: RuntimeSnapshot;
  transitioning?: boolean;
}

export interface RetiredActivation {
  version: number;
  hasClient: boolean;
  routes: Array<Pick<PluginRouteDefinition, 'method' | 'path'>>;
}

export interface PluginManagerOptions {
  builtinPluginsDir: string;
  userPluginsDir: string;
  appDataRoot: string;
}

export function resolveContainedRealFile(rootDir: string, relativeEntry: string): string | null {
  if (
    !relativeEntry ||
    relativeEntry.includes('\0') ||
    path.isAbsolute(relativeEntry) ||
    relativeEntry.split(/[\\/]/).includes('..')
  ) {
    return null;
  }
  const candidate = path.resolve(rootDir, relativeEntry);
  if (!fs.existsSync(candidate)) return null;
  try {
    const realRoot = fs.realpathSync(rootDir);
    const realTarget = fs.realpathSync(candidate);
    const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    if (!realTarget.toLowerCase().startsWith(prefix.toLowerCase())) {
      return null;
    }
    return fs.statSync(realTarget).isFile() ? realTarget : null;
  } catch {
    return null;
  }
}

export function matchPathTemplate(template: string, actual: string): Record<string, string> | null {
  const tSegs = template.split('/').filter(Boolean);
  const aSegs = actual.split('/').filter(Boolean);
  if (tSegs.length !== aSegs.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < tSegs.length; i++) {
    const t = tSegs[i]!;
    const a = aSegs[i]!;
    if (t.startsWith(':')) {
      try {
        params[t.slice(1)] = decodeURIComponent(a);
      } catch {
        return null;
      }
    } else if (t !== a) {
      return null;
    }
  }
  return params;
}
