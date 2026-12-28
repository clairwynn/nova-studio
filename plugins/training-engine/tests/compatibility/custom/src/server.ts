import fs from 'node:fs';
import path from 'node:path';
import {
  defineServerPlugin,
  TrainingRecipeSchema,
  type PluginContext,
  type RemoteFilePayload,
  type TrainingEngine,
  type TrainingRecipe,
  type TrainJobSpec,
  type TrainProgressEvent,
  type TrainTelemetryEvent,
} from '@stelaxis/plugin-sdk';
import {
  buildCustomGracefulStopScript, buildCustomInstallScript, buildCustomSmokeTestScript,
  buildRedactedEnvPreview, buildStandardEnvVars, CUSTOM_SMOKE_ENGINE_ID,
  CUSTOM_SMOKE_RESULT_PREFIX, CUSTOM_SMOKE_UNSUPPORTED_REASON, extractCustomResumeStepHint,
  INTERNAL_SMOKE_PROBE_ID_KEY, renderCommandTemplate, resolveCustomSmokeCapability,
  resolveCustomSmokeProbeId, resolveGracefulStopFile, resolveModelsDir,
  resolveRemoteResumePath, resolveResumeInputRemoteDir, shQuote, SMOKE_RESULT_PREFIX,
  STANDARD_ENV_VAR_NAMES, type BuildCustomSmokeOptions, type CustomSmokeCapability,
  type EnvPreviewRequest, type EnvPreviewResult,
} from './envBuilder.js';
import { assembleLaunchScript, buildOptionalTemplateEnvVars } from './launchWrapper.js';
import {
  compileSafeRegex, isTelemetryPrefixedLine, parseTelemetryLine,
  parseWithCompiledRegex, parseWithCustomRegex, sanitizeForRemoteSpec,
} from './protocol.js';
import { atomicWriteJson, createTemplateStore, TemplateStoreError, type CustomScriptTemplate } from './templates.js';

export {
  buildCustomGracefulStopScript, buildCustomInstallScript, buildCustomSmokeTestScript,
  buildRedactedEnvPreview, buildStandardEnvVars, CUSTOM_SMOKE_ENGINE_ID,
  CUSTOM_SMOKE_RESULT_PREFIX, CUSTOM_SMOKE_UNSUPPORTED_REASON, extractCustomResumeStepHint,
  INTERNAL_SMOKE_PROBE_ID_KEY, parseWithCompiledRegex, parseWithCustomRegex,
  renderCommandTemplate, resolveCustomSmokeCapability, resolveCustomSmokeProbeId,
  resolveGracefulStopFile, resolveModelsDir, resolveRemoteResumePath,
  resolveResumeInputRemoteDir, shQuote, SMOKE_RESULT_PREFIX, STANDARD_ENV_VAR_NAMES,
  type BuildCustomSmokeOptions, type CustomSmokeCapability, type EnvPreviewRequest, type EnvPreviewResult,
};

type CustomScriptTrainingEngine = TrainingEngine & {
  readonly supportsOneStepSmoke: false;
  readonly smokeCapability: 'unsupported';
  readonly smokeUnsupportedReason: string;
  readonly supportsOneStepSmokeForSpec: (spec?: TrainJobSpec) => boolean;
};

const DEFAULT_CUSTOM_RECIPE: TrainingRecipe = {
  id: 'custom-script-default',
  engineId: 'stelaxis.engine-custom-script',
  name: '自定义脚本通用模板',
  modelArch: 'custom',
  description: '零代码填写安装脚本与启动命令模板，自动接入标准 __STELAXIS_TELEMETRY__ 遥测、早停与零丢数据回收（通用非受控脚本不支持自动 1 步冒烟）',
  recommendedGpu: 'L4',
  minVramGb: 16,
  estimatedSecPerStepL4: 4.0,
  schemaVersion: 1,
  isBuiltin: true,
  defaultConfig: {
    steps: 1000,
    learningRate: 0.0001,
    loraRank: 16,
    batchSize: 1,
    gradAccum: 1,
    saveEvery: 250,
    resolution: 1024,
    disableSampling: true,
    cacheTextEmbeddings: false,
    supportsOneStepSmoke: false,
  },
  advancedFields: [
    { key: 'customInstallScript', label: '本次任务覆盖安装脚本（选填）', type: 'textarea', placeholder: '留空使用引擎默认安装脚本（支持多行 Bash）' },
    {
      key: 'customLaunchTemplate',
      label: '本次任务覆盖启动命令（选填）',
      type: 'textarea',
      placeholder: '可用变量：{{DATASET_DIR}} {{OUTPUT_DIR}} {{MODELS_DIR}} {{STEPS}} {{LR}} {{RANK}} {{JOB_NAME}} {{TRIGGER_WORD}}',
    },
  ],
  warnings: [
    '请确保自定义脚本将权重输出写入 {{OUTPUT_DIR}}，并按需监听 $STELAXIS_GRACEFUL_STOP_FILE 实现优雅早停。',
    '未声明受控 1 步冒烟能力的通用自定义脚本不支持自动 1 步冒烟探测；如需直接启动原训练路径，请保持关闭 1 步冒烟探测。',
  ],
};

export default defineServerPlugin({
  activate(ctx: PluginContext) {
    const customRecipesFile = path.join(ctx.dataDir, 'recipes.json');
    const templateStore = createTemplateStore(ctx.dataDir);
    const hasStorageProvider = (): boolean =>
      typeof ctx.registry.listStorageProviders === 'function' && ctx.registry.listStorageProviders().length > 0;

    const loadExtra = (): TrainingRecipe[] => {
      if (!fs.existsSync(customRecipesFile)) return [];
      try {
        const raw = JSON.parse(fs.readFileSync(customRecipesFile, 'utf8')) as unknown;
        if (!Array.isArray(raw)) return [];
        return raw.map((x) => TrainingRecipeSchema.safeParse(x)).filter((r) => r.success).map((r) => r.data);
      } catch {
        return [];
      }
    };
    const resolveTemplateForSpec = (spec?: TrainJobSpec): CustomScriptTemplate | null => {
      const tid = typeof spec?.extraConfig?.templateId === 'string' ? spec.extraConfig.templateId.trim() : '';
      return tid ? templateStore.get(tid) : null;
    };

    const reloadRegexes = () => ({
      stepRe: compileSafeRegex(ctx.settings.get<string>('stepRegex', '(\\d+)\\s*/\\s*(\\d+)')),
      lossRe: compileSafeRegex(ctx.settings.get<string>('lossRegex', 'loss[:=]\\s*([0-9]+(?:\\.[0-9]+)?)'), 'i'),
    });
    let { stepRe: cachedStepRe, lossRe: cachedLossRe } = reloadRegexes();
    const subSettings = ctx.events.on('settings.changed', (ev) => {
      if (ev.scope === ctx.pluginId) {
        const next = reloadRegexes();
        cachedStepRe = next.stepRe;
        cachedLossRe = next.lossRe;
      }
    });
    ctx.subscriptions.push(subSettings);

    const engine: CustomScriptTrainingEngine = {
      id: ctx.pluginId,
      displayName: '万能自定义脚本引擎（零代码扩展）',
      description: '通过自定义安装脚本 + 启动命令模板 + __STELAXIS_TELEMETRY__ JSONL 遥测与安全正则，零代码接入任意训练器（非受控脚本不支持自动 1 步冒烟）',
      supportsOneStepSmoke: false,
      smokeCapability: 'unsupported',
      smokeUnsupportedReason: CUSTOM_SMOKE_UNSUPPORTED_REASON,
      supportsOneStepSmokeForSpec: (spec) =>
        Boolean(spec && resolveCustomSmokeCapability(spec, resolveTemplateForSpec(spec)).supportsOneStepSmoke),
      getVersionInfo: async () => ({ pinnedRef: 'custom-script', mode: 'custom' }),
      listRecipes: async () => [DEFAULT_CUSTOM_RECIPE, ...loadExtra()],
      importRecipe: async (recipe) => {
        const parsed = TrainingRecipeSchema.parse({ ...recipe, engineId: ctx.pluginId, isBuiltin: false });
        if (parsed.id === DEFAULT_CUSTOM_RECIPE.id) {
          throw new Error(`配方 ID "${parsed.id}" 与内置模板冲突，请更换 ID 后重试`);
        }
        const list = loadExtra().filter((r) => r.id !== parsed.id);
        list.push(parsed);
        atomicWriteJson(customRecipesFile, list);
        return parsed;
      },
      deleteRecipe: async (recipeId) => {
        const prev = loadExtra();
        const next = prev.filter((r) => r.id !== recipeId);
        if (next.length === prev.length) return false;
        atomicWriteJson(customRecipesFile, next);
        return true;
      },
      buildInstallScript: (_runCtx, spec) =>
        buildCustomInstallScript(ctx.settings.get<string>('installScript', 'echo "ready"'), spec, resolveTemplateForSpec(spec)),
      resolveCheckpointRemoteDir: (_spec, runCtx) => resolveResumeInputRemoteDir(runCtx),
      buildJobFiles: (spec, runCtx): RemoteFilePayload[] => {
        const { datasetLocalPath: _omitLocal, resumeCheckpointPath: _omitCkpt, ...remoteSafeSpec } = spec;
        const sanitized = sanitizeForRemoteSpec(remoteSafeSpec);
        return [{ remotePath: `${runCtx.remoteRunDir}/job_spec.json`, content: JSON.stringify(sanitized, null, 2), mode: '0644' }];
      },
      buildLaunchScript: (spec, runCtx) => {
        const linked = resolveTemplateForSpec(spec);
        const tpl =
          (typeof spec.extraConfig?.customLaunchTemplate === 'string' && spec.extraConfig.customLaunchTemplate.trim()) ||
          linked?.launchCommand ||
          ctx.settings.get<string>('launchTemplate', 'echo "No launch template configured"');
        const envVars = {
          ...buildStandardEnvVars(spec, runCtx, { hasStorageProvider: hasStorageProvider() }),
          ...buildOptionalTemplateEnvVars(spec),
        };
        const cmd = renderCommandTemplate(tpl, {
          RUN_ID: envVars.STELAXIS_RUN_ID ?? runCtx.runId,
          DATASET_DIR: runCtx.remoteDatasetDir,
          OUTPUT_DIR: runCtx.remoteOutputDir,
          MODELS_DIR: envVars.STELAXIS_MODELS_DIR ?? '',
          RUN_DIR: runCtx.remoteRunDir,
          STEPS: spec.steps,
          LR: spec.learningRate,
          RANK: spec.loraRank,
          JOB_NAME: spec.jobName,
          TRIGGER: spec.triggerWord,
          TRIGGER_WORD: spec.triggerWord,
          BATCH_SIZE: spec.batchSize,
          GRAD_ACCUM: spec.gradAccum,
          SAVE_EVERY: spec.saveEvery,
          RESOLUTION: spec.resolution,
          RESUME_PATH: envVars.STELAXIS_RESUME_PATH ?? '',
          GRACEFUL_STOP_FILE: envVars.STELAXIS_GRACEFUL_STOP_FILE ?? resolveGracefulStopFile(runCtx),
        });
        return assembleLaunchScript({ runCtx, envVars, renderedCommand: cmd });
      },
      buildSmokeTestScript: (spec, runCtx) =>
        buildCustomSmokeTestScript(spec, runCtx, {
          hasStorageProvider: hasStorageProvider(),
          template: resolveTemplateForSpec(spec),
        }),
      buildGracefulStopScript: (runCtx) => buildCustomGracefulStopScript(runCtx),
      parseTelemetryLine: (line): TrainTelemetryEvent | null => {
        const telemetry = parseTelemetryLine(line);
        if (isTelemetryPrefixedLine(line)) return telemetry;
        const regexMetric = parseWithCompiledRegex(line, cachedStepRe, cachedLossRe);
        if (!telemetry && !regexMetric) return null;
        return { ...(regexMetric ?? {}), ...(telemetry ?? {}) };
      },
      parseLogLine: (line): TrainProgressEvent | null => {
        if (isTelemetryPrefixedLine(line)) {
          const ev = parseTelemetryLine(line);
          if (!ev) return null;
          if (ev.step === undefined && ev.loss === undefined && ev.speedText === undefined) return null;
          return { step: ev.step, totalSteps: ev.totalSteps, loss: ev.loss, speedText: ev.speedText };
        }
        return parseWithCompiledRegex(line, cachedStepRe, cachedLossRe);
      },
    };
    ctx.registry.registerTrainingEngine(engine);

    if (typeof ctx.registerRoute === 'function') {
      ctx.registerRoute({ method: 'GET', path: '/templates', handler: () => ({ status: 200, body: { ok: true, templates: templateStore.list() } }) });
      ctx.registerRoute({
        method: 'POST',
        path: '/templates',
        handler: (req) => {
          try {
            return { status: 200, body: { ok: true, template: templateStore.save(req.body) } };
          } catch (err) {
            if (err instanceof TemplateStoreError) return { status: err.status, body: { ok: false, error: err.message } };
            return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
          }
        },
      });
      ctx.registerRoute({
        method: 'DELETE',
        path: '/templates/:id',
        handler: (req) => {
          const id = (req.params.id ?? '').trim();
          if (!id) return { status: 400, body: { ok: false, error: '缺少模板 ID' } };
          try {
            const deleted = templateStore.remove(id);
            if (!deleted) return { status: 404, body: { ok: false, error: '找不到指定的自定义模板' } };
            return { status: 200, body: { ok: true, deleted: true, id } };
          } catch (err) {
            if (err instanceof TemplateStoreError) return { status: err.status, body: { ok: false, error: err.message } };
            return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
          }
        },
      });
      ctx.registerRoute({
        method: 'POST',
        path: '/env-preview',
        handler: (req) => {
          const payload = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as EnvPreviewRequest;
          const hasCoreHfToken = Boolean(typeof ctx.settings.getCore === 'function' && ctx.settings.getCore<string>('hfToken', '').trim());
          return {
            status: 200,
            body: { ok: true, ...buildRedactedEnvPreview(payload, { hasStorageProvider: hasStorageProvider(), hasCoreHfToken }) },
          };
        },
      });
    }
  },
});
