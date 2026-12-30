import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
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

const archiveTypes = ['application/zip', 'application/octet-stream', 'application/x-zip-compressed'];
const uploadLimit = 512 * 1024 * 1024;
const { id, version } = PluginManifestSchema.innerType().shape;
const installFolderBody = PluginActionOptionsSchema.pick({}).strip().extend({
  folderPath: SettingsFieldSchema.shape.key.refine((value) => value.trim().length > 0),
});

async function saveUpload(source: Readable, filename: string, expected: string | undefined) {
  let count = 0;
  const digest = createHash('sha256');
  const inspect = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      count += chunk.length;
      if (count > uploadLimit) { done(Object.assign(new Error('插件压缩包超过 512 MiB'), { statusCode: 413 })); return; }
      digest.update(chunk);
      done(null, chunk);
    },
  });
  await pipeline(source, inspect, createWriteStream(filename, { flags: 'wx', mode: 0o600 }));
  if (!count) throw new Error('请上传有效的 .zip 插件压缩包');
  if (expected && digest.digest('hex') !== expected) throw new Error('插件压缩包 SHA-256 校验不符');
}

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
    scope.removeContentTypeParser(archiveTypes);
    scope.addContentTypeParser(archiveTypes, (_request, payload, done) => done(null, payload));
    scope.post('/api/core/plugins/install-zip', { bodyLimit: uploadLimit }, async (req, reply) => {
      if (!(req.body instanceof Readable)) return reply.code(400).send({ ok: false, error: '请上传有效的 .zip 插件压缩包' });
      const query = (req.query ?? {}) as { expectedPluginId?: unknown; expectedVersion?: unknown };
      const pluginId = id.optional().safeParse(query.expectedPluginId);
      const targetVersion = version.optional().safeParse(query.expectedVersion);
      const checksum = req.headers['x-stelaxis-upload-sha256'];
      const contentLength = Number(req.headers['content-length']);
      if (Number.isFinite(contentLength) && contentLength > uploadLimit) {
        return reply.code(413).send({ ok: false, error: '插件压缩包超过 512 MiB' });
      }
      if (!pluginId.success || !targetVersion.success || (targetVersion.data && !pluginId.data) ||
          (checksum !== undefined && (typeof checksum !== 'string' || !/^[a-f0-9]{64}$/.test(checksum)))) {
        return reply.code(400).send({ ok: false, error: '无效的插件升级目标或校验值' });
      }
      const scratch = await fs.mkdtemp(path.join(dataDir, '.plugin-upload-'));
      const filename = path.join(scratch, 'archive.part');
      try {
        await saveUpload(req.body, filename, checksum);
        if (req.raw.aborted) return;
        const result = await plugins.installZipFileWithUpgrade(filename, {
          expectedPluginId: pluginId.data, expectedVersion: targetVersion.data,
        });
        return { ok: true, ...result };
      } catch (err) {
        if (err instanceof Error && 'statusCode' in err && err.statusCode === 413) {
          return reply.code(413).send({ ok: false, error: err.message });
        }
        return installationError(reply, err);
      } finally {
        await fs.rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 }).catch(() => undefined);
      }
    });
  });
}
