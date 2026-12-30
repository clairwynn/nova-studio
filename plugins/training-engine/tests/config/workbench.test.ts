import { describe, expect, it } from 'vitest';
import type { PluginContext, PluginHttpRequest, PluginRouteDefinition } from '@stelaxis/plugin-sdk';
import { attachWorkbench } from '../../src/config/workbench.js';
import { parseTrainConfig } from '../../src/config/schema.js';
import { PackError } from '../../src/packs/packSecurity.js';

function createWorkbenchHarness() {
  const store = new Map<string, unknown>();
  const routes = new Map<string, (req: PluginHttpRequest) => unknown>();
  const ctx = {
    settings: {
      get: <T>(key: string, fallback?: T) => (store.has(key) ? structuredClone(store.get(key)) : fallback) as T,
      set: (key: string, value: unknown) => { store.set(key, structuredClone(value)); },
    },
  } as unknown as PluginContext;
  const route = (method: PluginRouteDefinition['method'], path: string, fn: (r: PluginHttpRequest) => unknown) => {
    routes.set(`${method} ${path}`, fn);
  };
  attachWorkbench(ctx, route);
  const call = (method: string, path: string, body: unknown = {}, params: Record<string, string> = {}) => {
    const handler = routes.get(`${method} ${path}`);
    if (!handler) throw new Error(`missing route ${method} ${path}`);
    return handler({
      method, path, body, params, query: {}, headers: {}, signal: new AbortController().signal,
    } as unknown as PluginHttpRequest);
  };
  return { call };
}

describe('workbench preset routes', () => {
  it('supports atomic PATCH rename/overwrite and POST replaceId while preserving id and createdAt', () => {
    const { call } = createWorkbenchHarness();
    const baseCfg = parseTrainConfig({ mode: 'engine', modelPackId: 'moss_image', steps: 1000 });
    const created = call('POST', '/presets', { config: baseCfg, name: '初始方案', hardware: 'A100' }) as {
      presets: Array<{ id: string; name: string; createdAt: number; updatedAt: number; config?: { steps?: number } }>;
    };
    expect(created.presets).toHaveLength(1);
    const first = created.presets[0]!;

    const renamed = call('PATCH', '/presets/:id', { name: '重命名方案', hardware: 'L4' }, { id: first.id }) as {
      presets: Array<{ id: string; name: string; createdAt: number; defaultHardware?: string }>;
      preset: { id: string; name: string; createdAt: number; defaultHardware?: string };
    };
    expect(renamed.presets).toHaveLength(1);
    expect(renamed.preset).toMatchObject({ id: first.id, name: '重命名方案', createdAt: first.createdAt, defaultHardware: 'L4' });

    const nextCfg = parseTrainConfig({ mode: 'engine', modelPackId: 'moss_image', steps: 4000 });
    const overwritten = call('PATCH', '/presets/:id', { config: nextCfg, hardware: 'H100' }, { id: first.id }) as {
      presets: Array<{ id: string; name: string; config?: { steps?: number }; defaultHardware?: string }>;
      preset: { id: string; name: string; config?: { steps?: number }; defaultHardware?: string };
    };
    expect(overwritten.presets).toHaveLength(1);
    expect(overwritten.preset).toMatchObject({
      id: first.id, name: '重命名方案', defaultHardware: 'H100', config: { steps: 4000 },
    });

    const replaced = call('POST', '/presets', {
      config: parseTrainConfig({ mode: 'engine', modelPackId: 'anima', steps: 2500 }),
      name: '覆写方案', replaceId: first.id, hardware: 'L4',
    }) as {
      presets: Array<{ id: string; name: string; createdAt: number; modelPackId?: string }>;
      preset: { id: string; name: string; createdAt: number; modelPackId?: string };
    };
    expect(replaced.presets).toHaveLength(1);
    expect(replaced.preset).toMatchObject({
      id: first.id, name: '覆写方案', createdAt: first.createdAt, modelPackId: 'anima',
    });

    expect(() => call('PATCH', '/presets/:id', { name: '不存在' }, { id: 'missing-id' })).toThrow(PackError);
    expect(() => call('PATCH', '/presets/:id', {}, { id: first.id })).toThrow();
  });
});
