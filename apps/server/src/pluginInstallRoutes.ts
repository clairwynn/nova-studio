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

export function registerPluginInstallRoutes(app: FastifyInstance, plugins: PluginManager): void {
  app.post('/api/core/plugins/install-folder', async (req, reply) => {
    const body = (req.body ?? {}) as { folderPath?: unknown };
    if (typeof body.folderPath !== 'string' || body.folderPath.trim() === '') {
      return reply.code(400).send({ ok: false, error: '请提供有效的本地插件文件夹路径' });
    }
    try {
      return { ok: true, plugin: await plugins.installFromFolder(body.folderPath) };
    } catch (err) {
      return installationError(reply, err);
    }
  });

  app.post('/api/core/plugins/install-zip', { bodyLimit: 512 * 1024 * 1024 }, async (req, reply) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return reply.code(400).send({ ok: false, error: '请上传有效的 .zip 插件压缩包' });
    }
    const query = (req.query ?? {}) as { expectedPluginId?: unknown; expectedVersion?: unknown };
    const { expectedPluginId, expectedVersion } = query;
    if ((expectedPluginId !== undefined && (typeof expectedPluginId !== 'string' || !/^[a-z0-9][a-z0-9.-]{1,62}[a-z0-9]$/.test(expectedPluginId))) ||
      (expectedVersion !== undefined && (typeof expectedVersion !== 'string' || !expectedVersion || expectedVersion.length > 32 || !expectedPluginId))) {
      return reply.code(400).send({ ok: false, error: '无效的插件升级目标' });
    }
    try {
      const result = await plugins.installZipWithUpgrade(req.body, { expectedPluginId, expectedVersion });
      return { ok: true, ...result };
    } catch (err) {
      return installationError(reply, err);
    }
  });
}
