import type { PluginClientHandoff } from '@stelaxis/plugin-sdk';

export type PendingHandoff = {
  path: string;
  pluginId: string;
  version: number | null;
  handoff: PluginClientHandoff;
  visit: string;
};

// The payload stays in memory. Only the navigation that actually commits can
// consume it. A cancelled transition must not arm the next sidebar click.
export function prepareHandoff(path: string, pluginId: string, version: number | null,
  id: number, data: Omit<PluginClientHandoff, 'id'>): PendingHandoff {
  const handoff = { id, kind: data.kind, payload: structuredClone(data.payload) };
  return { path, pluginId, version, handoff, visit: crypto.getRandomValues(new Uint32Array(4)).join('-') };
}

export function matchingVisit(pending: PendingHandoff | null, path: string, state: unknown) {
  return pending && pending.path === path && typeof state === 'object' && state !== null &&
    'stelaxisVisit' in state && state.stelaxisVisit === pending.visit ? pending : null;
}
