import fs from 'node:fs';
import path from 'node:path';
import { defineServerPlugin, type PluginContext, type RunRecord } from '@nova/plugin-sdk';
import { resolveResumeInputFingerprint } from './artifactPolicy.js';
import { registerCatalogRoutes } from './catalogRoutes.js';
import { monitorRemoteAndFinish, type ActiveRunControl } from './monitor.js';
import { isProtectedGpu, sanitizeJobName, shQuote } from './policy.js';
import { registerPreflightRoutes } from './preflight.js';
import { redactSecretText } from './preflightAuth.js';
import { createUserPresetStore } from './profileImport.js';
import { registerHistoryRoutes } from './runHistory.js';
import { registerInterventionRoutes } from './runIntervention.js';
import { registerSampleRoutes } from './sampleRoutes.js';
import {
  isInsideRootDir,
  normCasePath,
  registerTrainRoutes,
  resolveIsolatedLocalOutputDir,
  sanitizeRunIdSegment,
} from './trainRunner.js';

export { parseModelProfileInput, createUserPresetStore, type UserTrainingPreset } from './profileImport.js';
export {
  buildWizardPatchFromRunConfig,
  scanRunLocalArtifacts,
  type LocalCheckpointInfo,
  type RunHistoryItem,
  type RunWizardPatch,
} from './runHistory.js';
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

function hasRunIdTag(dirPath: string, runId: string): boolean {
  const cleanId = runId.trim();
  if (!cleanId) return false;
  const base = normCasePath(path.basename(path.resolve(dirPath)));
  const raw = normCasePath(cleanId);
  const safe = normCasePath(sanitizeRunIdSegment(cleanId));
  return base === raw || base === safe || base.endsWith(`__${raw}`) || base.endsWith(`__${safe}`);
}

export function resolveReattachLocalOutputDir(run: RunRecord, outputRoot: string, safeJobName: string): string {
  const raw = typeof run.config?.localOutputDir === 'string' ? run.config.localOutputDir.trim() : '';
  if (raw && !raw.includes('\0') && path.isAbsolute(raw)) {
    const candidate = path.resolve(raw);
    const resolvedRoot = path.resolve(outputRoot);
    let rootReal = resolvedRoot;
    try { rootReal = fs.realpathSync(resolvedRoot); } catch { /* lexical fallback */ }
    const lexicalInside = isInsideRootDir(resolvedRoot, candidate);
    if (lexicalInside || hasRunIdTag(candidate, run.id)) {
      try {
        const lst = fs.lstatSync(candidate);
        if (!lst.isSymbolicLink() && lst.isDirectory() && (!lexicalInside || isInsideRootDir(rootReal, fs.realpathSync(candidate)))) {
          return candidate;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          try {
            const parent = path.dirname(candidate);
            const pLst = fs.lstatSync(parent);
            if (!pLst.isSymbolicLink() && pLst.isDirectory() && (!lexicalInside || isInsideRootDir(rootReal, path.join(fs.realpathSync(parent), path.basename(candidate))))) {
              return candidate;
            }
          } catch (pErr) { if ((pErr as NodeJS.ErrnoException)?.code === 'ENOENT') return candidate; }
        }
      }
    }
  }
  return resolveIsolatedLocalOutputDir(outputRoot, safeJobName, run.id);
}

function createReattachHandler(
  ctx: PluginContext,
  controls: Map<string, ActiveRunControl>,
  cleanupControl: (runId: string) => void,
  getLocalOutputRoot: () => string,
): (run: RunRecord) => Promise<void> {
  return async (run) => {
    if (controls.has(run.id)) return;
    if (run.status !== 'running') throw new Error(`任务在启动前阶段（${run.status}）中断，无法自动续接监控`);
    const provider = ctx.registry.getComputeProvider(run.providerId);
    const engine = run.engineId ? ctx.registry.getTrainingEngine(run.engineId) : null;
    if (!provider || !engine || !run.session || !run.remoteRunDir) throw new Error('缺少算力插件或训练器引擎，无法重附着');
    const ov = await provider.getOverview({ bypassCache: true });
    const live = ov.sessions.find((s) => s.name === run.session?.name);
    if (!live) throw new Error(`云端会话 ${run.session.name} 已不存在`);
    if (live.accountId && ov.activeAccountId && live.accountId !== ov.activeAccountId) {
      throw new Error(`云端会话 ${live.name} 属于其他账号，当前活跃账号不匹配，无法自动重附着`);
    }
    const probe = await provider.exec(
      live,
      `test -f ${shQuote(`${run.remoteRunDir}/train.pid`)} || test -f ${shQuote(`${run.remoteRunDir}/train.exit`)}`,
      { timeoutMs: 25_000 },
    );
    if (!probe.ok) throw new Error('云端未检测到 train.pid 或 train.exit，无法确认训练已启动');

    const safeName = sanitizeJobName(String(run.config.jobName || ''), run.id);
    const localOutputDir = resolveReattachLocalOutputDir(run, getLocalOutputRoot(), safeName);
    const remoteOutputDir = `${run.remoteRunDir}/output`;
    const driveOutputDir = typeof run.config.driveOutputDir === 'string' ? run.config.driveOutputDir : undefined;
    const session = { ...live, reused: Boolean(run.session?.reused) };
    const profileId =
      typeof run.config.profileId === 'string' && run.config.profileId.trim() ? run.config.profileId.trim()
        : typeof run.config.recipeId === 'string' && run.config.recipeId.trim() ? run.config.recipeId.trim() : undefined;
    const reattachedResumeFp = resolveResumeInputFingerprint(run) ?? undefined;
    const ctrl: ActiveRunControl = {
      runId: run.id, abort: new AbortController(), cancelled: false, stopSessionRequested: false,
      provider, engine, session, remoteRunDir: run.remoteRunDir,
      remoteDatasetDir: `${run.remoteRunDir}/dataset`, remoteOutputDir,
      remoteSecretsPath: `${run.remoteRunDir}/secrets.env`, driveOutputDir, localOutputDir,
      profileId, sampleDedupeSet: new Set<string>(),
      ...(reattachedResumeFp ? { resumeInputFingerprint: reattachedResumeFp } : {}),
    };
    controls.set(run.id, ctrl);
    ctx.runs.appendLog(run.id, 'info', `[+] 服务重启后已自动重附着云端会话 ${live.name}，继续监控与 15m 自动续期`);
    const protectedRun: RunRecord = isProtectedGpu(live.hardware, live.gpuName) ? { ...run, autoStop: false } : run;
    void monitorRemoteAndFinish({
      ctx, run: protectedRun, ctrl, provider, engine, session,
      remoteRunDir: run.remoteRunDir, remoteOutputDir,
      useDrive: Boolean(run.config.useDrive && provider.mountStorage),
      driveOutputDir, localOutputDir, requireVerifiedRecovery: true,
    })
      .catch((err) => {
        if (ctrl.pluginDisposing || ctrl.gracefulStopFailed) return;
        ctx.runs.updateRun(run.id, {
          status: 'failed',
          metrics: { message: redactSecretText(err instanceof Error ? err.message : String(err)), authUrl: undefined, authAccountEmail: undefined },
        });
      })
      .finally(() => cleanupControl(run.id));
  };
}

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
    registerPreflightRoutes(ctx, getLocalOutputRoot);
    registerTrainRoutes(ctx, controls, cleanupControl, getLocalOutputRoot);
    registerHistoryRoutes(ctx, getLocalOutputRoot);
    registerSampleRoutes(ctx);
    registerInterventionRoutes(ctx, controls);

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
          metrics: { message: '已确认授权，正在完成 Google Drive 挂载...', authUrl: undefined, authAccountEmail: undefined },
        });
        return { body: { ok: true } };
      },
    });
  },
});
