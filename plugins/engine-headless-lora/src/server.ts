import {
  defineServerPlugin,
  ModelProfileSchema,
  type ModelProfile,
  type PluginContext,
  type RemoteFilePayload,
  type TrainingEngine,
} from '@stelaxis/plugin-sdk';
import { analyzeTrainingDiagnostic } from './diagnostics.js';
import {
  buildHeadlessYamlConfig,
  compileProfileConfig,
  extractResolvedAssetPaths,
} from './configCompiler.js';
import {
  BUILTIN_PROFILES,
  BUILTIN_RECIPES,
  buildProfileDiagnosticItems,
  createProfileStore,
  isBuiltinProfileId,
  LEGACY_RECIPE_ID_ALIASES,
  profileToTrainingRecipe,
} from './profileStore.js';
import { getDefaultProfileQuantize, resolveProfileQuantize } from './quantizeConfig.js';
import {
  buildGracefulStopScriptText,
  buildInstallScriptText,
  buildLaunchScriptText,
  buildOnDemandSampleScriptText,
  buildSmokeTestScriptText,
} from './scriptBuilder.js';
import {
  createVersionRollbackStore,
  shQuote,
  validateGitRef,
  validateRepoUrl,
  writeJsonAtomic,
} from './security.js';
import { parseHeadlessProgressLine, parseHeadlessTelemetryLine } from './telemetryParser.js';
import {
  applyAutoFixSafely,
  estimateProfileVramGb,
  evaluateVramAndConflicts,
  toVramEstimateConfig,
} from './vramEstimator.js';

export {
  applyAutoFixSafely,
  buildHeadlessYamlConfig,
  BUILTIN_PROFILES,
  BUILTIN_RECIPES,
  compileProfileConfig,
  createProfileStore,
  createVersionRollbackStore,
  estimateProfileVramGb,
  evaluateVramAndConflicts,
  extractResolvedAssetPaths,
  getDefaultProfileQuantize,
  LEGACY_RECIPE_ID_ALIASES,
  parseHeadlessProgressLine,
  parseHeadlessTelemetryLine,
  profileToTrainingRecipe,
  resolveProfileQuantize,
  shQuote,
  toVramEstimateConfig,
  validateGitRef,
  validateRepoUrl,
  writeJsonAtomic,
};
export { buildSmokeTestScriptText, extractResumeStepHint, INTERNAL_SMOKE_PROBE_ID_KEY, isMainSecretsPath, resolveSmokeProbeId, SMOKE_RESULT_PREFIX } from './scriptBuilder.js';

export default defineServerPlugin({
  activate(ctx: PluginContext) {
    const profileStore = createProfileStore(ctx.dataDir, ctx.pluginId, {
      onWarn: (msg, meta) => ctx.logger.warn(msg, meta),
    });
    const versionStore = createVersionRollbackStore(ctx);

    const getUvTimeout = (): number => {
      const n = Number(ctx.settings.get<number>('uvTimeoutSec', 300) || 300);
      return Number.isFinite(n) && n >= 10 ? Math.round(n) : 300;
    };

    const engine: TrainingEngine & { readonly supportsOneStepSmoke: true; readonly smokeCapability: 'one_step_train'; readonly supportsOneStepSmokeForSpec: () => true } = {
      id: ctx.pluginId,
      displayName: '通用无头 LoRA 引擎（ModelProfile v2）',
      description: '基于声明式 ModelProfile 的通用无头 LoRA 训练引擎，支持热插拔画像、显存估算与版本回滚',
      supportsOneStepSmoke: true,
      supportsStorageFavorite: true,
      smokeCapability: 'one_step_train',
      supportsOneStepSmokeForSpec: () => true,
      getVersionInfo: async () => versionStore.getVersionInfo(),
      setPinnedRef: async (ref) => {
        versionStore.setPinnedRef(ref);
      },
      checkUpstreamUpdate: async () => {
        const repoUrl = validateRepoUrl(versionStore.getRepoUrl());
        const currentRef = versionStore.getPinnedRef();
        const m = repoUrl.match(/^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:\/|$)/i);
        if (!m || m[1] === '..' || m[2] === '..') {
          return { currentRef, latestCommit: null, hasUpdate: false, message: '非 GitHub 仓库，跳过自动更新检测' };
        }
        const apiUrl = `https://api.github.com/repos/${encodeURIComponent(m[1]!)}/${encodeURIComponent(m[2]!)}/commits/main`;
        const resp = await fetch(apiUrl, {
          headers: { 'User-Agent': 'Stelaxis/3.0' },
          signal: AbortSignal.timeout(10_000),
        });
        if (!resp.ok) {
          return { currentRef, latestCommit: null, hasUpdate: false, message: `检查上游失败（HTTP ${resp.status}）` };
        }
        const data = (await resp.json()) as { sha?: string; commit?: { message?: string } };
        const latest = (data.sha || '').slice(0, 7);
        const hasUpdate = Boolean(latest) && currentRef !== 'main' && !latest.startsWith(currentRef.slice(0, 7));
        return {
          currentRef,
          latestCommit: latest || null,
          hasUpdate,
          message: latest
            ? `上游最新 main: ${latest}（${(data.commit?.message || '').split('\n')[0]}）`
            : '未获取到上游 Commit',
        };
      },
      listRecipes: async () => profileStore.listRecipes(),
      importRecipe: async (recipe) => profileStore.importRecipe(recipe),
      deleteRecipe: async (recipeId) => profileStore.deleteRecipe(recipeId),
      listModelProfiles: async () => profileStore.listProfiles(),
      importModelProfile: async (profile) => profileStore.importProfile(profile),
      deleteModelProfile: async (profileId) => profileStore.deleteProfile(profileId),
      estimateVramGb: (profile, config) => estimateProfileVramGb(profile, config),
      buildInstallScript: () =>
        buildInstallScriptText(versionStore.getRepoUrl(), versionStore.getPinnedRef(), versionStore.getLastKnownGoodRef(), getUvTimeout()),
      // ai-toolkit auto-resumes from <training_folder>/<jobName>; isolate to <remoteRunDir>/resume when not resuming.
      // trainLaunch records resumeInputFingerprint so unchanged inputs inside remoteOutputDir never count as delivered output.
      resolveCheckpointRemoteDir: (spec, runCtx) => {
        const safeJob = String(spec.jobName || '').replace(/[\\/]+/g, '_').replace(/\.{2,}/g, '_').replace(/^\.+/, '').trim() || 'job';
        return spec.resumeCheckpointPath?.trim() ? `${runCtx.remoteOutputDir}/${safeJob}` : `${runCtx.remoteRunDir}/resume`;
      },
      buildJobFiles: (spec, runCtx): RemoteFilePayload[] => {
        const profile = profileStore.getProfile(spec.recipeId);
        if (profile) {
          const compiled = compileProfileConfig(profile, spec, runCtx);
          return [{ remotePath: compiled.remotePath, content: compiled.yaml, mode: '0644' }];
        }
        const legacyRecipe = profileStore.findLegacyRecipe(spec.recipeId);
        if (!legacyRecipe) {
          throw new Error(`找不到训练模型画像或配方：${spec.recipeId}`);
        }
        const yamlContent = buildHeadlessYamlConfig(
          spec,
          legacyRecipe,
          runCtx,
          extractResolvedAssetPaths(spec.extraConfig),
        );
        return [{ remotePath: `${runCtx.remoteRunDir}/job_config.yaml`, content: yamlContent, mode: '0644' }];
      },
      buildLaunchScript: (spec, runCtx) => buildLaunchScriptText(runCtx, spec),
      buildSmokeTestScript: (spec, runCtx) => buildSmokeTestScriptText(spec, runCtx),
      buildGracefulStopScript: (runCtx) => buildGracefulStopScriptText(runCtx),
      buildOnDemandSampleScript: (runCtx, prompt) => buildOnDemandSampleScriptText(runCtx, prompt),
      parseLogLine: parseHeadlessProgressLine,
      parseTelemetryLine: parseHeadlessTelemetryLine,
      analyzeTrainingDiagnostic,
    };

    ctx.registry.registerTrainingEngine(engine);
    ctx.registerDiagnostic(() => {
      const diagnostics = profileStore.getDiagnostics();
      const profiles = profileStore.listProfiles();
      return buildProfileDiagnosticItems(ctx.pluginId, profiles, diagnostics);
    });

    ctx.registerRoute({
      method: 'GET', path: '/check-update',
      handler: async () => {
        try { return { body: await engine.checkUpstreamUpdate!() }; }
        catch (err) { return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } }; }
      },
    });
    ctx.registerRoute({ method: 'GET', path: '/version', handler: () => ({ body: { ...versionStore.getVersionInfo(), ...versionStore.getState() } }) });
    ctx.registerRoute({
      method: 'POST', path: '/pin-ref',
      handler: (req) => {
        const body = (req.body ?? {}) as { ref?: string };
        if (!body.ref?.trim()) return { status: 400, body: { ok: false, error: '请填写有效的分支或 Commit' } };
        try {
          const versionInfo = versionStore.setPinnedRef(body.ref.trim());
          return { body: { ok: true, versionInfo, lastKnownGoodRef: versionStore.getLastKnownGoodRef() } };
        } catch (err) { return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } }; }
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/install-result',
      handler: (req) => {
        const body = (req.body ?? {}) as { ok?: boolean; ref?: string; error?: string };
        if (typeof body.ok !== 'boolean') return { status: 400, body: { ok: false, error: '缺少布尔字段 ok' } };
        try {
          const state = versionStore.recordInstallResult(body.ok, body.ref, body.error);
          return { body: { ok: true, versionInfo: versionStore.getVersionInfo(), ...state } };
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/rollback-ref',
      handler: () => {
        try {
          return { body: versionStore.rollbackToLastKnownGoodRef() };
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }
      },
    });
    ctx.registerRoute({
      method: 'GET',
      path: '/profiles',
      handler: () => {
        const profiles = profileStore.listProfiles();
        const diagnostics = profileStore.getDiagnostics({ refresh: false });
        return { body: { profiles, diagnostics } };
      },
    });
    ctx.registerRoute({
      method: 'GET',
      path: '/profiles/diagnostics',
      handler: () => {
        const diagnostics = profileStore.getDiagnostics();
        return { body: { ok: diagnostics.length === 0, diagnostics } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/profiles/import',
      handler: (req) => {
        const raw =
          req.body && typeof req.body === 'object' && 'profile' in (req.body as Record<string, unknown>)
            ? (req.body as { profile: unknown }).profile
            : req.body;
        try {
          return { body: { ok: true, profile: profileStore.importProfile(raw) } };
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }
      },
    });
    ctx.registerRoute({
      method: 'DELETE',
      path: '/profiles/:id',
      handler: (req) => {
        const id = req.params.id ?? '';
        if (isBuiltinProfileId(id)) return { status: 400, body: { ok: false, error: '内置模型画像禁止删除' } };
        const deleted = profileStore.deleteProfile(id);
        return deleted
          ? { body: { ok: true, deleted: true } }
          : { status: 404, body: { ok: false, error: `未找到自定义画像：${id}` } };
      },
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/vram-estimate',
      handler: (req) => {
        const body = (req.body ?? {}) as {
          profileId?: string;
          profile?: unknown;
          config?: Record<string, unknown>;
          gpuVramGb?: number;
          applyAutoFix?: boolean;
        };
        let profile: ModelProfile | null = null;
        try {
          profile =
            body.profile !== undefined
              ? ModelProfileSchema.parse(body.profile)
              : body.profileId
                ? profileStore.getProfile(body.profileId)
                : null;
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }
        if (!profile) return { status: 404, body: { ok: false, error: '未找到指定模型画像' } };
        try {
          const evaluation = evaluateVramAndConflicts(profile, body.config, body.gpuVramGb);
          const autoFix = body.applyAutoFix
            ? applyAutoFixSafely(profile, body.config ?? {}, body.gpuVramGb)
            : undefined;
          return { body: { ok: true, ...evaluation, ...(autoFix ? { autoFix } : {}) } };
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }
      },
    });
  },
});
