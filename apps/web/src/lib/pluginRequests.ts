import type { PluginClientHandoff, PluginClientHost, PluginDescriptor } from '@nova/plugin-sdk';
import { apiFetch } from './api.js';

type PluginVersion = number | null | undefined;
type ReadPluginVersion = (pluginId: string) => PluginVersion;

export function activePluginVersion(
  plugins: readonly PluginDescriptor[] | undefined, pluginId: string,
): PluginVersion {
  const plugin = plugins?.find((item) => item.manifest.id === pluginId);
  return plugin?.enabled && plugin.status === 'active' ? plugin.loadedAt : undefined;
}

export function pluginIdFromPath(path: string, prefix: '/p/' | '/api/plugins/'): string | undefined {
  if (!path.startsWith(prefix)) return undefined;
  const part = path.slice(prefix.length).split(/[/?#]/, 1)[0] ?? '';
  try { return decodeURIComponent(part) || undefined; } catch { return undefined; }
}

function retired(): DOMException {
  return new DOMException('插件状态已变更，请重试', 'AbortError');
}

function isRetiredResponse(data: unknown): boolean {
  return typeof data === 'object' && data !== null && 'code' in data && data.code === 'PLUGIN_LIFECYCLE_CHANGED';
}

async function requestWhileCurrent<T>(
  fetchJson: PluginClientHost['fetchJson'],
  subscribe: PluginClientHost['subscribe'],
  isCurrent: () => boolean,
  path: string,
  init?: RequestInit,
): Promise<T> {
  if (!isCurrent()) throw retired();
  const scope = new AbortController();
  const unsubscribe = subscribe((event) => {
    if (event.type === 'plugin.changed' && !isCurrent()) scope.abort(retired());
  });
  const signal = init?.signal ? AbortSignal.any([init.signal, scope.signal]) : scope.signal;
  try {
    const result = await fetchJson<T>(path, { ...init, signal });
    if (!isCurrent() || isRetiredResponse(result)) throw retired();
    signal.throwIfAborted();
    return result;
  } finally {
    unsubscribe();
  }
}

export function fetchActivePlugin<T>(
  readVersion: ReadPluginVersion, subscribe: PluginClientHost['subscribe'], path: string, init?: RequestInit,
): Promise<T> {
  const target = pluginIdFromPath(path, '/api/plugins/');
  if (!target) return apiFetch<T>(path, init);
  const version = readVersion(target);
  const headers = new Headers(init?.headers);
  if (typeof version === 'number') headers.set('x-nova-plugin-activation', String(version));
  return requestWhileCurrent(apiFetch, subscribe, () => version !== undefined && readVersion(target) === version, path, { ...init, headers });
}

export function scopePluginHost(
  host: PluginClientHost, readVersion: ReadPluginVersion, pluginId: string,
  loadedAt: number | null, handoff?: PluginClientHandoff,
): PluginClientHost {
  const isCurrent = () => readVersion(pluginId) === loadedAt;
  return {
    ...host,
    handoff,
    fetchJson: <T,>(path: string, init?: RequestInit) =>
      requestWhileCurrent<T>(host.fetchJson, host.subscribe, isCurrent, path, init),
    subscribe: (listener) => host.subscribe((event) => { if (isCurrent()) listener(event); }),
    toast: (...args) => { if (isCurrent()) host.toast(...args); },
    navigate: (...args) => { if (isCurrent()) host.navigate(...args); },
  };
}
