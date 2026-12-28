import fs from 'node:fs';
import type { PluginContext } from '@stelaxis/plugin-sdk';
import {
  isSafeRunId,
  isSafeSampleFileName,
  resolveContainedSampleFile,
} from './monitorSamples.js';

export function registerSampleRoutes(ctx: PluginContext): void {
  ctx.registerRoute({
    method: 'GET',
    path: '/runs/:id/samples/:file',
    handler: async (req) => {
      const runId = req.params.id ?? '';
      const fileName = req.params.file ?? '';

      if (!isSafeRunId(runId) || !isSafeSampleFileName(fileName)) {
        return {
          status: 400,
          body: { ok: false, error: '非法样本路径或不支持的图片格式（仅允许单段 .png/.jpg/.jpeg/.webp）' },
        };
      }

      const run = ctx.runs.getRun(runId);
      if (!run || run.pluginId !== ctx.pluginId) {
        return { status: 404, body: { ok: false, error: '找不到对应的训练任务' } };
      }

      const resolved = resolveContainedSampleFile(ctx.dataDir, runId, fileName);
      if (!resolved.ok) {
        return { status: resolved.status, body: { ok: false, error: resolved.error } };
      }

      try {
        const buffer = await fs.promises.readFile(resolved.filePath);
        if (buffer.length <= 0) {
          return { status: 404, body: { ok: false, error: '样本预览图为空文件' } };
        }
        return {
          status: 200,
          headers: {
            'Content-Type': resolved.mime,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, max-age=60',
          },
          body: buffer,
        };
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
        if (code === 'ENOENT') {
          return { status: 404, body: { ok: false, error: '样本预览图不存在' } };
        }
        return {
          status: 500,
          body: { ok: false, error: `读取样本预览图失败：${err instanceof Error ? err.message : String(err)}` },
        };
      }
    },
  });
}
