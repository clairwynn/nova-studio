import { StorageFavoriteIdentitySchema, TrainingDiagnosticSchema, type PluginContext, type RunRecord } from '@stelaxis/plugin-sdk';
import { readRunDeliveryState } from './delivery.js';
import { redactManifestConfig, redactManifestText } from './manifestRedaction.js';
import { buildWizardPatchFromRunConfig } from './runHistory.js';
import { resolveTrainingModelSource } from './trainingModelSource.js';
import { createDiagnosticContext, diagnosticSecrets, resolveDiagnosticProfile } from './trainingDiagnosis.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function originalResumePath(run: RunRecord): string | undefined {
  const cfg = run.config;
  const value = cfg.resumeCheckpointPath ?? (isRecord(cfg.extraConfig) ? cfg.extraConfig.resumeCheckpointPath : undefined);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function registerDiagnosticFixRoute(ctx: PluginContext): void {
  ctx.registerRoute({
    method: 'POST', path: '/runs/:id/diagnostic-fix',
    handler: async (req) => {
      const id = req.params.id?.trim() ?? '';
      const fail = (status: number, error: string) => ({ status, body: { ok: false, error } });
      if (!id || id.length > 120 || !/^[\w.-]+$/u.test(id)) return fail(400, '训练任务编号无效');
      if (req.body != null && (!isRecord(req.body) || Object.keys(req.body).length > 0)) {
        return fail(400, '仅使用任务保存的诊断，不接收自定义修复参数');
      }
      const run = ctx.runs.getRun(id);
      if (!run || run.pluginId !== ctx.pluginId || run.kind !== 'train') return fail(404, '找不到指定的训练任务');
      if (run.status !== 'failed') return fail(409, '训练结束并确认失败后才能应用诊断修复');
      const parsed = TrainingDiagnosticSchema.safeParse(run.metrics.trainingDiagnostic);
      const patch = parsed.success ? parsed.data.autoFixPatch : undefined;
      const delivery = readRunDeliveryState(run);
      if (delivery?.retryable || (parsed.success && parsed.data.action === 'retry_delivery')) {
        return fail(409, '请先重试产物交付，无需重新训练');
      }
      if (!patch) return fail(409, '当前诊断没有可执行的训练参数修复');
      const secrets = diagnosticSecrets(ctx);
      const serializedPatch = JSON.stringify(patch);
      if (redactManifestText(serializedPatch, secrets) !== serializedPatch) return fail(409, '诊断修复含不安全参数，请手动检查');
      const engineId = run.engineId || (typeof run.config.engineId === 'string' ? run.config.engineId : '');
      const engine = engineId ? ctx.registry.getTrainingEngine(engineId) : null;
      const profile = engine ? await resolveDiagnosticProfile(engine, run) : null;
      if (!engine || !createDiagnosticContext(run, engine, run.session, profile).isPatchSupported?.(patch)) {
        return fail(409, '当前模型、显卡或参数已不支持这项修复，请手动检查');
      }
      const { storageFavorite, storageFavoriteIdentity } = run.config;
      if (storageFavorite !== undefined || storageFavoriteIdentity !== undefined) {
        if (!profile || !StorageFavoriteIdentitySchema.safeParse(storageFavoriteIdentity).success) {
          return fail(409, '原模型收藏身份无法核验，请重新选择模型收藏');
        }
        const modelSource = await resolveTrainingModelSource(ctx, engine, profile, storageFavorite, storageFavoriteIdentity);
        if (!modelSource.ok) return fail(409, modelSource.error);
      }
      const latest = ctx.runs.getRun(id);
      if (req.signal.aborted || !latest || latest.status !== 'failed' || latest.updatedAt !== run.updatedAt
        || JSON.stringify(latest.metrics.trainingDiagnostic) !== JSON.stringify(run.metrics.trainingDiagnostic)
        || JSON.stringify(latest.config) !== JSON.stringify(run.config)) {
        return fail(409, '训练状态已更新，请重新查看诊断');
      }

      const resumeCheckpointPath = originalResumePath(run);
      const expectedAccountId = typeof run.config.expectedAccountId === 'string' && run.config.expectedAccountId.trim()
        ? run.config.expectedAccountId.trim() : undefined;
      const wizardPatch = buildWizardPatchFromRunConfig(run, {
        mode: resumeCheckpointPath ? 'resume' : 'reproduce', resumeCheckpointPath,
      });
      const minVramMib = run.config.minVramMib;
      const snapshot = {
        ...wizardPatch,
        autoStopOnFinish: wizardPatch.autoStopOnFinish ?? run.autoStop,
        ...(typeof minVramMib === 'number' && Number.isSafeInteger(minVramMib) && minVramMib >= 0
          ? { minVramGb: minVramMib / 1024 } : {}),
        ...(expectedAccountId ? { expectedAccountId } : {}),
        ...(typeof run.config.enableSmokeTest === 'boolean' ? { enableSmokeTest: run.config.enableSmokeTest } : {}),
        ...(typeof run.config.autoRetry === 'boolean' ? { autoRetry: run.config.autoRetry } : {}),
      };
      const restored = redactManifestConfig(snapshot, secrets);
      if (JSON.stringify(restored) !== JSON.stringify(snapshot)) {
        return fail(409, '原模型、路径或高级参数含敏感信息，无法安全原样恢复');
      }
      return { status: 200, body: { ok: true, runId: id, wizardPatch: restored, autoFixPatch: patch } };
    },
  });
}
