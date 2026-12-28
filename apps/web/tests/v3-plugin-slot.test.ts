import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginClientHost, PluginClientModule, PluginDescriptor, StelaxisEvent } from '@stelaxis/plugin-sdk';
import {
  loadPluginClientModule, PluginDirectory, PluginOwner, renderPluginSlot, retainActivePluginClients,
} from '../src/lib/pluginHost.js';
import { activePluginVersion, fetchActivePlugin, scopePluginHost } from '../src/lib/pluginRequests.js';

function entry(id: string, version = 1): PluginDescriptor {
  return {
    manifest: {
      id, apiVersion: '3', name: id, version: '1.0.0', category: 'dataset', description: '',
      entry: { client: 'dist/client.mjs' }, permissions: [],
      contributes: {
        group: 'training', topbarWidget: false, settings: [],
        navItems: [{ id: 'home', label: id, path: '/p/' + id, hiddenInSidebar: true, icon: 'Box', order: 1, section: 'workspace' }],
      },
    },
    sourcePath: '/isolated', sourceType: 'builtin', status: 'active', enabled: true, lastError: null, loadedAt: version,
  };
}

const editor = 'stelaxis.dataset-studio';
const tagger = 'stelaxis.dataset-tagger';
const collector = 'stelaxis.dataset-collector';
const render = (id: string, version: number, page: PluginClientModule['Page']) =>
  loadPluginClientModule(id, version, async () => ({ default: { Page: page } }));

function directory() {
  const plugins = [entry(editor), entry(tagger), entry(collector)];
  const readVersion = (id: string) => activePluginVersion(plugins, id);
  const listeners = new Set<(event: StelaxisEvent) => void>();
  const subscribe: PluginClientHost['subscribe'] = (listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const host: PluginClientHost = {
    apiBase: '', pickFile: async () => null, pickDirectory: async () => null, openExternal: async () => {},
    toast: vi.fn(), navigate: vi.fn(), subscribe, renderPluginSlot,
    fetchJson: (path, init) => fetchActivePlugin(readVersion, subscribe, path, init),
    isPluginActive: (id) => readVersion(id) !== undefined,
  };
  const view = () => renderToStaticMarkup(React.createElement(
    PluginDirectory.Provider, { value: { host, plugins, readVersion } },
    React.createElement(PluginOwner, { id: editor, children: renderPluginSlot({
      pluginId: tagger, path: 'selection', fallback: '手动编辑',
    }) }),
  ));
  function setPlugin(id: string, version?: number) {
    const item = plugins.find((p) => p.manifest.id === id)!;
    item.loadedAt = version ?? null;
    item.status = version === undefined ? 'disabled' : 'active';
    item.enabled = version !== undefined;
    retainActivePluginClients(plugins);
    for (const fn of listeners) fn({ type: 'plugin.changed', plugins });
  }
  return { plugins, host, readVersion, listeners, view, setPlugin };
}

afterEach(() => {
  retainActivePluginClients([]);
  vi.unstubAllGlobals();
});

describe('embedded plugin activation', () => {
  it('mounts a hidden page, blocks cycles to the owner and leaves manual editing on disable', async () => {
    const { view, setPlugin } = directory();
    await render(editor, 1, () => 'unexpected editor');
    await render(tagger, 1, ({ host, pluginId, subPath }) => React.createElement(
      'div', null, pluginId, '/', subPath, host.renderPluginSlot?.({ pluginId: collector }) as React.ReactNode,
    ));
    await render(collector, 1, ({ host }) => host.renderPluginSlot?.({ pluginId: editor, fallback: '只读词典' }));
    expect(view()).toBe('<div>stelaxis.dataset-tagger/selection只读词典</div>');
    setPlugin(tagger);
    expect(view()).toBe('手动编辑');
    setPlugin(tagger, 2);
    expect(view()).toBe('手动编辑');
    await render(tagger, 2, () => '新版本');
    expect(view()).toBe('新版本');
  });

  it('coalesces imports and discards a late bundle after an activation change', async () => {
    const { view, setPlugin } = directory();
    const late = Promise.withResolvers<{ default: PluginClientModule }>();
    const load = vi.fn(() => late.promise);
    const first = loadPluginClientModule(tagger, 1, load);
    const second = loadPluginClientModule(tagger, 1, load);
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(1);
    setPlugin(tagger, 2);
    await render(tagger, 2, () => 'v2');
    late.resolve({ default: { Page: () => 'v1' } });
    expect(await Promise.all([first, second])).toEqual([null, null]);
    expect(view()).toBe('v2');
  });

  it('can retry after a failed import, but cannot activate a missing or retired client', async () => {
    const { view, plugins } = directory();
    await expect(loadPluginClientModule(tagger, 1, async () => ({}))).rejects.toThrow('默认模块');
    expect(await loadPluginClientModule(tagger, 1, async () => ({ default: { retired: true } }))).toBeNull();
    expect(view()).toBe('手动编辑');
    await render(tagger, 1, () => '在线');
    expect(view()).toBe('在线');
    delete plugins[1]!.manifest.entry.client;
    expect(view()).toBe('手动编辑');
    plugins.splice(1, 1);
    expect(view()).toBe('手动编辑');
  });
});

describe('retiring plugin requests and subscriptions', () => {
  const path = '/api/plugins/' + collector + '/dictionary';
  it.each([tagger, collector])('retires a cross-plugin request when %s stops, even for an uncooperative transport', async (id) => {
    const { setPlugin, host, listeners, readVersion } = directory();
    const scoped = scopePluginHost(host, readVersion, tagger, 1);
    const requests: RequestInit[] = [];
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
      requests.push(init);
      return new Promise<Response>(() => {});
    });
    const result = scoped.fetchJson(path);
    expect(new Headers(requests[0]!.headers).get('x-stelaxis-plugin-activation')).toBe('1');
    setPlugin(id);
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests[0]!.signal?.aborted).toBe(true);
    expect(listeners.size).toBe(0);
    await expect(scoped.fetchJson(path)).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests).toHaveLength(1);
  });

  it('drops stale notifications, modal actions and writes after the embedding view unmounts', async () => {
    const { host, listeners, readVersion } = directory();
    const life = new AbortController();
    const scoped = scopePluginHost(host, readVersion, tagger, 1, undefined, () => life.signal);
    const onEvent = vi.fn();
    const unsubscribe = scoped.subscribe(onEvent);
    const fetch = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetch);
    const pending = scoped.fetchJson(path);
    life.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(listeners.size).toBe(0);
    unsubscribe();
    scoped.toast('success', 'done');
    scoped.navigate('/');
    await expect(scoped.fetchJson(path, { method: 'PATCH' })).rejects.toMatchObject({ name: 'AbortError' });
    expect(host.navigate).not.toHaveBeenCalled();
    expect(host.toast).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('passes fresh requests and blocks stale activations without touching the new instance', async () => {
    const { host, setPlugin, readVersion, listeners } = directory();
    const old = scopePluginHost(host, readVersion, tagger, 1);
    const seen = vi.fn();
    old.subscribe(seen);
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetch);
    await expect(old.fetchJson(path)).resolves.toEqual({ ok: true });
    expect(listeners.size).toBe(1);
    setPlugin(tagger, 2);
    expect(seen).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
    await expect(old.fetchJson(path)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
