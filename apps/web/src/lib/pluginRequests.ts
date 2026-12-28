import type { PluginClientHandoff, PluginClientHost, PluginDescriptor } from '@stelaxis/plugin-sdk';
import { apiFetch } from './api.js';

type PluginVersion = number | null | undefined;
export type ReadPluginVersion = (pluginId: string) => PluginVersion;

export function activePluginVersion(
  plugins: readonly PluginDescriptor[] | undefined, pluginId: string,
): PluginVersion {
  const plugin = plugins?.find((item) => item.manifest.id === pluginId);
  return plugin?.enabled && plugin.status === 'active' ? plugin.loadedAt : undefined;
}

export function pluginIdFromPath(path: string, prefix: '/p/' | '/api/plugins/'): string | undefined {
  if (!path.startsWith(prefix)) return undefined;
  const part = path.slice(prefix.length).split(/[/?#]/, 1)[0] ?? '';
  try {
    const id = decodeURIComponent(part);
    return /^[a-z0-9][a-z0-9.-]{1,62}[a-z0-9]$/.test(id) ? id : undefined;
  } catch { return undefined; }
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
  lifetime?: AbortSignal,
): Promise<T> {
  if (!isCurrent()) throw retired();
  const scope = new AbortController();
  const signals = [scope.signal];
  if (init?.signal) signals.push(init.signal);
  if (lifetime) signals.push(lifetime);
  const signal = signals.length > 1 ? AbortSignal.any(signals) : scope.signal;
  signal.throwIfAborted();
  const unsubscribe = subscribe((event) => {
    if (event.type === 'plugin.changed' && !isCurrent()) scope.abort(retired());
  });
  let stop: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    // Cached queries and custom transports can ignore abort. Retire the subscriber independently.
    const cancelled = new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
    });
    const result = await Promise.race([fetchJson<T>(path, { ...init, signal }), cancelled]);
    if (!isCurrent() || isRetiredResponse(result)) throw retired();
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (!isCurrent() || isRetiredResponse(error)) throw retired();
    throw error;
  } finally {
    if (stop) signal.removeEventListener('abort', stop);
    unsubscribe();
  }
}

export function fetchActivePlugin<T>(
  readVersion: ReadPluginVersion, subscribe: PluginClientHost['subscribe'], path: string, init?: RequestInit,
): Promise<T> {
  const target = pluginIdFromPath(path, '/api/plugins/');
  if (!target && path.startsWith('/api/plugins/')) return Promise.reject(retired());
  if (!target) return apiFetch<T>(path, init);
  const version = readVersion(target);
  const headers = new Headers(init?.headers);
  if (typeof version === 'number') headers.set('x-stelaxis-plugin-activation', String(version));
  return requestWhileCurrent(apiFetch, subscribe, () => version !== undefined && readVersion(target) === version, path, { ...init, headers });
}

export function scopePluginHost(
  host: PluginClientHost, readVersion: ReadPluginVersion, pluginId: string,
  loadedAt: number | null, handoff?: PluginClientHandoff,
  lifetime?: () => AbortSignal,
): PluginClientHost {
  const isCurrent = () => !lifetime?.().aborted && readVersion(pluginId) === loadedAt;
  return {
    ...host,
    handoff,
    fetchJson: <T,>(path: string, init?: RequestInit) =>
      requestWhileCurrent<T>(host.fetchJson, host.subscribe, isCurrent, path, init, lifetime?.()),
    subscribe: (listener) => {
      if (!isCurrent()) return () => {};
      const signal = lifetime?.();
      let release: (() => void) | undefined;
      const dispose = () => {
        signal?.removeEventListener('abort', dispose);
        release?.();
        release = undefined;
      };
      release = host.subscribe((event) => { if (isCurrent()) listener(event); else dispose(); });
      if (isCurrent()) signal?.addEventListener('abort', dispose, { once: true });
      else dispose();
      return dispose;
    },
    isPluginActive: (id) => isCurrent() && readVersion(id) !== undefined,
    renderPluginSlot: host.renderPluginSlot && ((props) => isCurrent() ? host.renderPluginSlot?.(props) : props.fallback),
    pickFile: async (...args) => isCurrent() ? host.pickFile(...args) : null,
    pickDirectory: async (...args) => isCurrent() ? host.pickDirectory(...args) : null,
    openExternal: async (...args) => { if (isCurrent()) await host.openExternal(...args); },
    toast: (...args) => { if (isCurrent()) host.toast(...args); },
    navigate: (...args) => { if (isCurrent()) host.navigate(...args); },
  };
}
