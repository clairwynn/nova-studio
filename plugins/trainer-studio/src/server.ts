import fs from 'node:fs';
import path from 'node:path';
import { defineServerPlugin, type PluginContext } from '@nova/plugin-sdk';
import { registerCatalogRoutes } from './catalogRoutes.js';
import type { ActiveRunControl } from './monitor.js';
import { createUserPresetStore } from './profileImport.js';
import { createReattachHandler, registerTrainRoutes } from './trainRunner.js';

export { parseModelProfileInput, createUserPresetStore, type UserTrainingPreset } from './profileImport.js';
export {
  EstimateRequestSchema,
  StartTrainPayloadSchema,
  GPU_VRAM_GB,
  GPU_TIER_CATALOG,
  evaluateTrainingEstimate,
  resolveGpuVramGb,
  type EstimateConflict,
  type EstimateResult,
  type VramSegment,
} from './validator.js';

export default defineServerPlugin({
  activate(ctx: PluginContext) {
    const controls = new Map<string, ActiveRunControl>();
    const presetStore = createUserPresetStore(ctx.dataDir);

    const cleanupControl = (runId: string) => {
      const ctrl = controls.get(runId);
      if (ctrl?.extendTimer) clearInterval(ctrl.extendTimer);
      if (ctrl?.driveBackupTimer) clearInterval(ctrl.driveBackupTimer);
      controls.delete(runId);
    };

    ctx.subscriptions.push({
      dispose: () => {
        for (const ctrl of controls.values()) {
          ctrl.pluginDisposing = true;
          if (ctrl.extendTimer) clearInterval(ctrl.extendTimer);
          if (ctrl.driveBackupTimer) clearInterval(ctrl.driveBackupTimer);
          ctrl.abort.abort();
        }
        controls.clear();
      },
    });

    const getLocalOutputRoot = (): string => {
      const configured = ctx.settings.getCore<string>('outputDir', '').trim();
      const dir = configured ? path.resolve(configured) : path.join(ctx.appDataRoot, 'output');
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };

    ctx.runs.registerReattachHandler(
      ctx.pluginId,
      createReattachHandler(ctx, controls, cleanupControl, getLocalOutputRoot),
    );

    registerCatalogRoutes(ctx, presetStore);
    registerTrainRoutes(ctx, controls, cleanupControl, getLocalOutputRoot);

    ctx.registerRoute({
      method: 'POST',
      path: '/confirm-drive',
      handler: (req) => {
        const body = (req.body ?? {}) as { runId?: string };
        const ctrl = body.runId
          ? controls.get(body.runId)
          : Array.from(controls.values()).find((c) => c.confirmDriveAuth);
        if (!ctrl?.confirmDriveAuth) {
          return { status: 400, body: { ok: false, error: '当前无等待 Drive 授权的训练任务' } };
        }
        ctrl.confirmDriveAuth();
        ctrl.confirmDriveAuth = undefined;
        ctx.runs.updateRun(ctrl.runId, {
          status: 'mounting',
          metrics: {
            message: '已确认授权，正在完成 Google Drive 挂载...',
            authUrl: undefined,
            authAccountEmail: undefined,
          },
        });
        return { body: { ok: true } };
      },
    });

    ctx.registerRoute({
      method: 'POST',
      path: '/cancel',
      handler: async (req) => {
        const body = (req.body ?? {}) as { runId?: string; stopSession?: boolean };
        if (!body.runId) return { status: 400, body: { ok: false, error: '缺少 runId' } };
        const ctrl = controls.get(body.runId);
        if (!ctrl) return { status: 404, body: { ok: false, error: '未找到活跃中的该训练任务' } };
        ctrl.cancelled = true;
        ctrl.stopSessionRequested = Boolean(body.stopSession);
        ctrl.abort.abort();
        ctx.runs.updateRun(body.runId, {
          status: 'cancelling',
          metrics: { message: '正在安全中止训练...', authUrl: undefined, authAccountEmail: undefined },
        });
        return { body: { ok: true } };
      },
    });
  },
});
