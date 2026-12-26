import type { NovaEvent } from './plugin.js';

export interface PluginClientHandoff {
  id: number;
  kind: string;
  payload: Record<string, unknown>;
}

export interface PluginClientHost {
  apiBase: string;
  fetchJson<T = unknown>(path: string, init?: RequestInit): Promise<T>;
  toast(level: 'info' | 'success' | 'warning' | 'error', title: string, detail?: string): void;
  pickDirectory(title?: string): Promise<string | null>;
  pickFile(opts?: { title?: string; extensions?: string[] }): Promise<string | null>;
  openExternal(url: string): Promise<void>;
  subscribe(listener: (event: NovaEvent) => void): () => void;
  isPluginActive?(pluginId: string): boolean;
  handoff?: PluginClientHandoff;
  navigate(path: string, handoff?: Omit<PluginClientHandoff, 'id'>): void;
}

export interface PluginClientModule {
  Page?: (props: { host: PluginClientHost; pluginId: string; subPath?: string }) => unknown;
  TopbarWidget?: (props: { host: PluginClientHost; pluginId: string }) => unknown;
}

export function defineClientPlugin(mod: PluginClientModule): PluginClientModule {
  return mod;
}
