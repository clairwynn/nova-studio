import Fastify from 'fastify';
import { StelaxisDatabase } from '@stelaxis/core';
import { PluginManifestSchema, type PluginDescriptor } from '@stelaxis/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { pluginCompatibility, registerPluginDiagnosticsExport } from '../src/pluginDiagnosticsExport.js';

const id = 'ext.local-demo';
const privateMarker = 'P19-MOCK-SECRET';
function plugin(sourceType: PluginDescriptor['sourceType'] = 'user'): PluginDescriptor {
  return {
    manifest: PluginManifestSchema.parse({
      id, apiVersion: '2', version: '1.2.3+' + privateMarker, name: privateMarker, category: 'utility',
      entry: { server: 'dist/server.mjs' }, contributes: { group: 'system' }, permissions: ['fs.output'],
      description: privateMarker,
    }),
    sourcePath: 'C:/Users/fixture/LocalAddon',
    sourceType, enabled: false, status: 'error', lastError: privateMarker, loadedAt: null,
  };
}

describe('P19 external-plugin diagnostic projection', () => {
  it('exports status, compatibility and recent upgrade summaries without paths or setting values', async () => {
    const app = Fastify();
    const db = new StelaxisDatabase(':memory:');
    const descriptor = plugin();
    descriptor.manifest.settingsSchemaVersion = 3;
    const snapshots = [{
      backupId: 'fixture-backup-1', previousVersion: '1.2.2+' + privateMarker,
      targetVersion: '1.2.3', outcome: 'rolled_back' as const, createdAt: 12,
      rawPath: privateMarker,
    }];
    registerPluginDiagnosticsExport(app, { getPlugin: (requested) => requested === id ? descriptor : null, getUpgradeHistory: () => snapshots }, db);
    try {
      db.commitMigratedSettings(id, {
        targetVersion: 2, nextValues: { opaqueKey: privateMarker, visibleKey: 'C:/Users/fixture/AssetRoot' },
        secretKeys: new Set(['opaqueKey']),
      });
      const response = await app.inject('/api/core/plugins/' + id + '/diagnostics-export');
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['content-disposition']).toContain('stelaxis-ext.local-demo-diagnostics.json');
      expect(response.json()).toMatchObject({
        schema: 1, pluginId: id, version: '1.2.3', enabled: false, status: 'error',
        compatibility: { api: 'native-v2', declaredSettingsVersion: 3, storedSettingsVersion: 2, settings: 'migration-pending' },
        settingsSummary: { savedFields: 2, secretFields: 1 },
        recentUpgrades: [{ backupId: 'fixture-backup-1', previousVersion: '1.2.2', targetVersion: '1.2.3', outcome: 'rolled_back' }],
      });
      for (const denied of [privateMarker, 'C:/Users/fixture/', 'LocalAddon', 'AssetRoot', 'opaqueKey', 'sourcePath', 'lastError']) {
        expect(response.body).not.toContain(denied);
      }
      descriptor.manifest.apiVersion = '1';
      descriptor.manifest.settingsSchemaVersion = 1;
      expect(pluginCompatibility(descriptor, db)).toMatchObject({ api: 'compat-v1', settings: 'newer-settings' });
      descriptor.manifest.apiVersion = '3';
      descriptor.manifest.settingsSchemaVersion = 2;
      expect((await app.inject('/api/core/plugins/' + id + '/diagnostics-export')).json().compatibility)
        .toMatchObject({ api: 'native-v3', apiVersion: '3', settings: 'current' });
      expect(pluginCompatibility(plugin('builtin'), db)).toMatchObject({ api: 'native-v2' });
      expect((await app.inject('/api/core/plugins/ext.missing/diagnostics-export')).statusCode).toBe(404);
    } finally {
      await app.close();
      db.close();
    }
  });

  it('rejects builtin requests and returns a safe error if history is unavailable', async () => {
    const app = Fastify();
    const descriptor = plugin('builtin');
    registerPluginDiagnosticsExport(app, {
      getPlugin: () => descriptor,
      getUpgradeHistory: () => { throw new Error(privateMarker + ' C:/Users/fixture/history.json'); },
    });
    try {
      const uri = '/api/core/plugins/' + id + '/diagnostics-export';
      expect((await app.inject(uri)).statusCode).toBe(404);
      descriptor.sourceType = 'user';
      const failed = await app.inject(uri);
      expect(failed.statusCode).toBe(503);
      expect(failed.body).not.toContain(privateMarker);
      expect(failed.body).not.toContain('C:/Users/fixture/');
    } finally {
      await app.close();
    }
  });
});
