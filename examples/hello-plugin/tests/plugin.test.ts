import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import type { Disposable, PluginContext, PluginRouteDefinition, PluginServerModule } from '@stelaxis/plugin-sdk';

it('loads the built server, serves its status route and disposes registered resources', async () => {
  const { default: plugin } = await import('../dist/server.mjs') as { default: PluginServerModule };
  const manifest = JSON.parse(await readFile(new URL('../stelaxis.plugin.json', import.meta.url), 'utf8'));
  expect(manifest.apiVersion).toBe('3');
  const routes = new Map<string, PluginRouteDefinition>();
  const diagnostics = new Set<Parameters<PluginContext['registerDiagnostic']>[0]>();
  const subscriptions: Disposable[] = [];
  const track = (dispose: () => void) => {
    const item = { dispose };
    subscriptions.push(item);
    return item;
  };
  const context = {
    manifest,
    registerRoute(route: PluginRouteDefinition) {
      routes.set(route.path, route);
      return track(() => { routes.delete(route.path); });
    },
    registerDiagnostic(diagnostic: Parameters<PluginContext['registerDiagnostic']>[0]) {
      diagnostics.add(diagnostic);
      return track(() => { diagnostics.delete(diagnostic); });
    },
  } satisfies Pick<PluginContext, 'manifest' | 'registerRoute' | 'registerDiagnostic'>;

  await plugin.activate(context as PluginContext);
  try {
    const status = routes.get('/status');
    expect(status?.method).toBe('GET');
    expect(await status?.handler({
      method: 'GET', path: '/status', query: {}, params: {}, headers: {},
      body: null, signal: new AbortController().signal,
    })).toEqual({ body: { ok: true, version: manifest.version } });
    const [diagnostic] = diagnostics;
    expect(await diagnostic?.()).toEqual([expect.objectContaining({ id: 'status', ok: true })]);
  } finally {
    await plugin.deactivate?.();
    for (const entry of subscriptions.reverse()) await entry.dispose();
  }
  expect(routes.size).toBe(0);
  expect(diagnostics.size).toBe(0);
});
