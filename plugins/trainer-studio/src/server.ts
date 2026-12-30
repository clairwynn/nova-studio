import { z } from 'zod';
import { registerNative } from './v3/controller.js';
import fs from 'node:fs';
import path from 'node:path';
import { defineServerPlugin, type PluginContext } from '@stelaxis/plugin-sdk';
import { registerCatalogRoutes } from './catalogRoutes.js';
import { registerDeliveryRoutes } from './deliveryRoutes.js';
import { verifyApprovedRelayCheckpoint } from './resumeSpec.js';
import type { ActiveRunControl } from './monitor.js';
import { registerPreflightRoutes } from './preflight.js';
import { createUserPresetStore } from './profileImport.js';
import { registerHistoryRoutes } from './runHistory.js';
import { createCancelTrainingInternal, registerInterventionRoutes } from './runIntervention.js';
import { registerSampleRoutes } from './sampleRoutes.js';
import { createReattachHandler } from './trainReattach.js';
import { createTrainStartController, registerTrainRoutes } from './trainRunner.js';

export { parseModelProfileInput, createUserPresetStore, type UserTrainingPreset } from './profileImport.js';
export {
  buildWizardPatchFromRunConfig,
  scanRunLocalArtifacts,
  type LocalCheckpointInfo,
  type RunHistoryItem,
  type RunWizardPatch,
} from './runHistory.js';
export { resolveReattachLocalOutputDir } from './trainReattach.js';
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

    const getLocalOutputRoot = (): string => {
      const configured = ctx.settings.getCore<string>('outputDir', '').trim();
      const dir = configured ? path.resolve(configured) : path.join(ctx.appDataRoot, 'output');
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };

    const native = registerNative(ctx, getLocalOutputRoot, createTrainStartController(ctx, controls, cleanupControl, getLocalOutputRoot));
    const startController = native.controller;
    const cancelTrainingInternal = createCancelTrainingInternal(ctx, controls);

    ctx.subscriptions.push({
      dispose: () => {
        for (const ctrl of controls.values()) {
          ctrl.pluginDisposing = true;
          if (ctrl.extendTimer) clearInterval(ctrl.extendTimer);
          if (ctrl.driveBackupTimer) clearInterval(ctrl.driveBackupTimer);
          ctrl.abort.abort();
        }
        controls.clear();
        startController.clearCaches();
      },
    });

    const reattachPrevious = createReattachHandler(ctx, controls, cleanupControl, getLocalOutputRoot);
    ctx.runs.registerReattachHandler(
      ctx.pluginId,
      run => native.owns(run) ? native.attach(run) : reattachPrevious(run),
    );

    const workloadDisposable = ctx.registry.registerTrainingWorkload?.({
      id: ctx.pluginId,
      displayName: ctx.manifest?.name || '训练',
      verifyRelayCheckpoint: (checkpoint) => verifyApprovedRelayCheckpoint(ctx, checkpoint),
      startTraining: async (payload, opts) => {
        const res = await startController.startTraining(payload, opts);
        if (!res.ok) return { accepted: false, status: res.status, error: res.error };
        return {
          accepted: true,
          runId: res.run.id,
          run: res.run,
          deduplicated: res.deduplicated,
          status: res.status,
        };
      },
      pauseTraining: native.pause,
      resumeTraining: native.resume,
      cancelTraining: async (runId, opts) => {
        if (native.owns(ctx.runs.getRun(runId))) return native.stop(runId);
        const res = cancelTrainingInternal(runId, opts);
        return res.ok
          ? { accepted: true, status: res.status }
          : { accepted: false, status: res.status, error: res.error };
      },
      findRunByIdempotencyKey: (key) => startController.findRunByIdempotencyKey(key),
    });
    if (workloadDisposable && !ctx.subscriptions.includes(workloadDisposable)) {
      ctx.subscriptions.push(workloadDisposable);
    }

    registerCatalogRoutes(ctx, presetStore);
    registerPreflightRoutes(ctx, getLocalOutputRoot);
    registerTrainRoutes(ctx, controls, cleanupControl, getLocalOutputRoot, startController);
    registerHistoryRoutes(ctx, getLocalOutputRoot);
    registerDeliveryRoutes(ctx, { getLocalOutputRoot });
    registerSampleRoutes(ctx);
    registerInterventionRoutes(ctx, controls, cancelTrainingInternal);

    ctx.registerRoute({
      method: 'POST',
      path: '/confirm-drive',
      handler: (req) => {
        const input=z.object({runId:z.string().min(1).max(192).regex(/^[a-zA-Z0-9][a-zA-Z0-9:._-]*$/u).optional()}).strict().safeParse(req.body??{});
        if(!input.success)return {status:400,body:{ok:false,error:'任务编号无效'}};
        const body=input.data;
        const ctrl = body.runId
          ? controls.get(body.runId) ?? native.active.get(body.runId)
          : [...controls.values(), ...native.active.values()].find((c) => c.confirmDriveAuth);
        if (!ctrl?.confirmDriveAuth) {
          return { status: 400, body: { ok: false, error: '当前无等待 Drive 授权的训练任务' } };
        }
        ctrl.confirmDriveAuth();
        ctrl.confirmDriveAuth = undefined;
        ctx.runs.updateRun(ctrl.runId, {
          status: 'mounting',
          metrics: { message: '已确认授权，正在完成 Google Drive 挂载...', authUrl: undefined, authAccountEmail: undefined },
        });
        return { body: { ok: true } };
      },
    });
  },
});
