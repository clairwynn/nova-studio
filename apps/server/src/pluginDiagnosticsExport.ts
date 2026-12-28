import type { FastifyInstance } from 'fastify';
import type { StelaxisDatabase, PluginManager } from '@stelaxis/core';
import type { PluginDescriptor } from '@stelaxis/plugin-sdk';

type PluginSettingsReader = Pick<StelaxisDatabase, 'getScopeSchemaVersion' | 'getScopeSettingsBaseline'>;
type DiagnosticsPlugins = Pick<PluginManager, 'getPlugin' | 'getUpgradeHistory'>;

export function pluginCompatibility(plugin: PluginDescriptor, db?: PluginSettingsReader) {
  const { id, apiVersion, settingsSchemaVersion } = plugin.manifest;
  const stored = db?.getScopeSchemaVersion(id);
  const target = settingsSchemaVersion ?? 0;
  return {
    apiVersion,
    api: apiVersion === '3' ? 'native-v3' as const
      : apiVersion === '2' ? 'native-v2' as const : 'compat-v1' as const,
    declaredSettingsVersion: target,
    storedSettingsVersion: stored ?? null,
    settings: stored === undefined ? 'unknown' as const
      : stored > target ? 'newer-settings' as const
      : stored < target ? 'migration-pending' as const : 'current' as const,
  };
}

export function pluginCompatibilityMap(plugins: Pick<PluginManager, 'listPlugins'>, db: PluginSettingsReader) {
  return Object.fromEntries(plugins.listPlugins().filter((plugin) => plugin.sourceType === 'user')
    .map((plugin) => [plugin.manifest.id, pluginCompatibility(plugin, db)]));
}

// Drop arbitrary version suffixes, manifest text and configuration values.
function diagnosticVersion(version: string): string | null {
  return /^[0-9]{1,8}[.][0-9]{1,8}[.][0-9]{1,8}(?=$|[-+])/.exec(version)?.[0] ?? null;
}

async function makeReport(plugin: PluginDescriptor, plugins: DiagnosticsPlugins, db?: PluginSettingsReader) {
  const { id, version, permissions } = plugin.manifest;
  const compatibility = pluginCompatibility(plugin, db);
  const snapshots = await plugins.getUpgradeHistory(id);
  const settings = db?.getScopeSettingsBaseline(id).entries;
  return {
    schema: 1,
    pluginId: id,
    version: diagnosticVersion(version),
    enabled: plugin.enabled,
    status: plugin.status,
    compatibility,
    requestedPermissions: [...new Set(permissions)].sort(),
    checks: [
      { id: 'activation', ok: plugin.status !== 'error', status: plugin.status },
      { id: 'settings-compatibility', ok: compatibility.settings !== 'newer-settings', status: compatibility.settings },
    ],
    settingsSummary: {
      savedFields: settings?.length ?? null,
      secretFields: settings?.filter((field) => field.isSecret).length ?? null,
    },
    recentUpgrades: snapshots.slice(0, 10).flatMap((entry) => (
      /^[0-9a-z-]{1,80}$/i.test(entry.backupId) && Number.isFinite(entry.createdAt) ? [{
        backupId: entry.backupId,
        previousVersion: diagnosticVersion(entry.previousVersion),
        targetVersion: diagnosticVersion(entry.targetVersion),
        outcome: entry.outcome,
        createdAt: entry.createdAt,
      }] : []
    )),
  };
}

export function registerPluginDiagnosticsExport(
  app: FastifyInstance, plugins: DiagnosticsPlugins, db?: PluginSettingsReader,
): void {
  app.get<{ Params: { pluginId: string } }>('/api/core/plugins/:pluginId/diagnostics-export', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const plugin = plugins.getPlugin(request.params.pluginId);
    if (!plugin || plugin.sourceType !== 'user') return reply.code(404).send({ ok: false, error: '找不到外部插件' });
    try {
      const report = await makeReport(plugin, plugins, db);
      reply.header('Content-Disposition', 'attachment; filename="stelaxis-' + plugin.manifest.id + '-diagnostics.json"');
      return report;
    } catch {
      return reply.code(503).send({ ok: false, error: '暂时无法导出插件诊断，请重试' });
    }
  });
}
