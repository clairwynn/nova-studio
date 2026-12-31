import { Readable } from 'node:stream';
import { acceptBinaryUploads, archiveLimit, requestLifetime, UploadError, withBinaryUpload } from './binaryUpload.js';
import { PluginActionOptionsSchema, PluginManifestSchema, SettingsFieldSchema } from '@stelaxis/plugin-sdk';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { PluginInUseError, PluginUpgradeConflictError, PluginUpgradeRollbackError, type PluginManager } from '@stelaxis/core';

function installationError(reply: FastifyReply, err: unknown) {
  if (err instanceof PluginUpgradeRollbackError) {
    return reply.code(err.rolledBack ? 422 : 500).send({
      ok: false, code: err.code, error: err.message, stage: err.stage,
      rolledBack: err.rolledBack, restoredVersion: err.restoredVersion,
    });
  }
  if (err instanceof PluginInUseError) {
    return reply.code(409).send({ ok: false, code: err.code, error: err.message, activeRuns: err.activeRuns });
  }
  if (err instanceof PluginUpgradeConflictError) {
    return reply.code(409).send({ ok: false, code: err.code, error: err.message });
  }
  const fallback = '插件安装失败，请检查清单、版本和安装位置';
  const error = err instanceof Error && /^[\u4e00-\u9fff]/u.test(err.message) ? err.message : fallback;
  return reply.code(400).send({ ok: false, error });
}

const { id, version } = PluginManifestSchema.innerType().shape;
const installFolderBody = PluginActionOptionsSchema.pick({}).strip().extend({
  folderPath: SettingsFieldSchema.shape.key.refine((value) => value.trim().length > 0),
});

export function registerPluginInstallRoutes(app: FastifyInstance, plugins: PluginManager, dataDir: string): void {
  app.post('/api/core/plugins/install-folder', async (req, reply) => {
    const parsed = installFolderBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: '请提供有效的本地插件文件夹路径' });
    }
    try {
      return { ok: true, plugin: await plugins.installFromFolder(parsed.data.folderPath) };
    } catch (err) {
      return installationError(reply, err);
    }
  });

  void app.register(async scope => {
    acceptBinaryUploads(scope);
    scope.post('/api/core/plugins/install-zip', async (req, reply) => {
      if (!(req.body instanceof Readable)) return reply.code(400).send({ ok: false, error: '请上传有效的 .zip 插件压缩包' });
      const query = (req.query ?? {}) as { expectedPluginId?: unknown; expectedVersion?: unknown };
      const pluginId = id.optional().safeParse(query.expectedPluginId);
      const targetVersion = version.optional().safeParse(query.expectedVersion);
      if (!pluginId.success || !targetVersion.success || (targetVersion.data && !pluginId.data)) {
        return reply.code(400).send({ ok: false, error: '无效的插件升级目标' });
      }
      const lifetime = requestLifetime(req, reply);
      try {
        const result = await withBinaryUpload(req.body, req.headers, { dataDir, limit: archiveLimit, signal: lifetime.signal },
          ({ filename }) => plugins.installZipFileWithUpgrade(filename, {
            expectedPluginId: pluginId.data, expectedVersion: targetVersion.data,
          }));
        return { ok: true, ...result };
      } catch (err) {
        if (lifetime.signal.aborted) return;
        if (err instanceof UploadError) {
          if (!req.raw.complete) reply.header('connection','close');
          return reply.code(err.statusCode).send({ ok: false, error: err.message });
        }
        return installationError(reply, err);
      } finally {
        lifetime.dispose();
      }
    });
  });
}
