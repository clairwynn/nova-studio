import fs from 'node:fs';
import path from 'node:path';
import {
  defineServerPlugin,
  TrainingRecipeSchema,
  type PluginContext,
  type RemoteFilePayload,
  type RemoteTrainContext,
  type TrainingEngine,
  type TrainingRecipe,
  type TrainJobSpec,
  type TrainProgressEvent,
} from '@nova/plugin-sdk';

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const DEFAULT_CUSTOM_RECIPE: TrainingRecipe = {
  id: 'custom-script-default',
  engineId: 'nova.engine-custom-script',
  name: '自定义脚本通用模板',
  modelArch: 'custom',
  description: '零代码填写安装脚本与启动命令模板，自动接入抢卡、日志监控与零丢数据回收',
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
  },
  advancedFields: [
    {
      key: 'customInstallScript',
      label: '本次任务覆盖安装脚本（选填）',
      type: 'textarea',
      placeholder: '留空使用引擎默认安装脚本（支持多行 Bash）',
    },
    {
      key: 'customLaunchTemplate',
      label: '本次任务覆盖启动命令（选填）',
      type: 'textarea',
      placeholder: '可用变量：{{DATASET_DIR}} {{OUTPUT_DIR}} {{STEPS}} {{LR}} {{RANK}} {{JOB_NAME}} {{TRIGGER}}',
    },
  ],
  warnings: ['请确保自定义脚本将权重输出写入 {{OUTPUT_DIR}}，以便结束时自动打包并分片回传本机。'],
};

/**
 * Safely renders a shell command template:
 * - Numeric variables are interpolated as plain numbers.
 * - String variables are strictly POSIX single-quoted so spaces and metacharacters cannot split tokens or inject commands.
 */
export function renderCommandTemplate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_m, key: string) => {
    if (!(key in vars)) return '';
    const v = vars[key];
    if (typeof v === 'number') {
      return Number.isFinite(v) ? String(v) : '0';
    }
    return shQuote(String(v ?? ''));
  });
}

function compileSafeRegex(pattern: string, flags?: string): RegExp | null {
  if (!pattern || pattern.length > 256) return null;
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

export function parseWithCompiledRegex(
  line: string,
  stepRe: RegExp | null,
  lossRe: RegExp | null,
): TrainProgressEvent | null {
  const clipped = line.length > 512 ? line.slice(0, 512) : line;
  let step: number | undefined;
  let totalSteps: number | undefined;
  let loss: number | undefined;
  if (stepRe) {
    const sm = clipped.match(stepRe);
    if (sm && sm[1]) {
      const s = Number(sm[1]);
      if (Number.isFinite(s)) step = s;
      if (sm[2]) {
        const t = Number(sm[2]);
        if (Number.isFinite(t)) totalSteps = t;
      }
    }
  }
  if (lossRe) {
    const lm = clipped.match(lossRe);
    if (lm && lm[1]) {
      const l = Number(lm[1]);
      if (Number.isFinite(l)) loss = l;
    }
  }
  if (step === undefined && loss === undefined) return null;
  return { step, totalSteps, loss };
}

export function parseWithCustomRegex(
  line: string,
  stepPattern: string,
  lossPattern: string,
): TrainProgressEvent | null {
  return parseWithCompiledRegex(line, compileSafeRegex(stepPattern), compileSafeRegex(lossPattern, 'i'));
}

export function buildCustomInstallScript(defaultScript: string, spec?: TrainJobSpec): string {
  const override =
    typeof spec?.extraConfig?.customInstallScript === 'string' && spec.extraConfig.customInstallScript.trim()
      ? spec.extraConfig.customInstallScript.trim()
      : '';
  const body = override || defaultScript || 'echo "ready"';
  return `set -euo pipefail\n${body}`;
}

export default defineServerPlugin({
  activate(ctx: PluginContext) {
    const customRecipesFile = path.join(ctx.dataDir, 'recipes.json');
    const loadExtra = (): TrainingRecipe[] => {
      if (!fs.existsSync(customRecipesFile)) return [];
      try {
        const raw = JSON.parse(fs.readFileSync(customRecipesFile, 'utf8')) as unknown[];
        return raw
          .map((x) => TrainingRecipeSchema.safeParse(x))
          .filter((r) => r.success)
          .map((r) => r.data);
      } catch {
        return [];
      }
    };
    const saveExtra = (list: TrainingRecipe[]): void => {
      const tmp = `${customRecipesFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
      fs.renameSync(tmp, customRecipesFile);
    };

    let cachedStepRe = compileSafeRegex(ctx.settings.get<string>('stepRegex', '(\\d+)\\s*/\\s*(\\d+)'));
    let cachedLossRe = compileSafeRegex(
      ctx.settings.get<string>('lossRegex', 'loss[:=]\\s*([0-9]+(?:\\.[0-9]+)?)'),
      'i',
    );
    const subSettings = ctx.events.on('settings.changed', (ev) => {
      if (ev.scope === ctx.pluginId) {
        cachedStepRe = compileSafeRegex(ctx.settings.get<string>('stepRegex', '(\\d+)\\s*/\\s*(\\d+)'));
        cachedLossRe = compileSafeRegex(
          ctx.settings.get<string>('lossRegex', 'loss[:=]\\s*([0-9]+(?:\\.[0-9]+)?)'),
          'i',
        );
      }
    });
    ctx.subscriptions.push(subSettings);

    const engine: TrainingEngine = {
      id: ctx.pluginId,
      displayName: '万能自定义脚本引擎（零代码扩展）',
      description: '通过自定义安装脚本 + 启动命令模板 + 日志正则，零代码接入任意训练器',
      getVersionInfo: async () => ({ pinnedRef: 'custom-script', mode: 'custom' }),
      listRecipes: async () => [DEFAULT_CUSTOM_RECIPE, ...loadExtra()],
      importRecipe: async (recipe) => {
        const parsed = TrainingRecipeSchema.parse({ ...recipe, engineId: ctx.pluginId, isBuiltin: false });
        if (parsed.id === DEFAULT_CUSTOM_RECIPE.id) {
          throw new Error(`配方 ID "${parsed.id}" 与内置模板冲突，请更换 ID 后重试`);
        }
        const list = loadExtra().filter((r) => r.id !== parsed.id);
        list.push(parsed);
        saveExtra(list);
        return parsed;
      },
      deleteRecipe: async (recipeId) => {
        const prev = loadExtra();
        const next = prev.filter((r) => r.id !== recipeId);
        if (next.length === prev.length) return false;
        saveExtra(next);
        return true;
      },
      buildInstallScript: (_runCtx, spec) => {
        const defaultScript = ctx.settings.get<string>('installScript', 'echo "ready"');
        return buildCustomInstallScript(defaultScript, spec);
      },
      buildJobFiles: (spec, runCtx): RemoteFilePayload[] => {
        const { datasetLocalPath: _omitLocal, resumeCheckpointPath: _omitCkpt, ...remoteSafeSpec } = spec;
        return [
          {
            remotePath: `${runCtx.remoteRunDir}/job_spec.json`,
            content: JSON.stringify(remoteSafeSpec, null, 2),
            mode: '0644',
          },
        ];
      },
      buildLaunchScript: (spec, runCtx) => {
        const tpl =
          (typeof spec.extraConfig.customLaunchTemplate === 'string' && spec.extraConfig.customLaunchTemplate.trim()) ||
          ctx.settings.get<string>('launchTemplate', 'echo "No launch template configured"');
        const cmd = renderCommandTemplate(tpl, {
          DATASET_DIR: runCtx.remoteDatasetDir,
          OUTPUT_DIR: runCtx.remoteOutputDir,
          RUN_DIR: runCtx.remoteRunDir,
          STEPS: spec.steps,
          LR: spec.learningRate,
          RANK: spec.loraRank,
          JOB_NAME: spec.jobName,
          TRIGGER: spec.triggerWord,
          BATCH_SIZE: spec.batchSize,
          GRAD_ACCUM: spec.gradAccum,
          SAVE_EVERY: spec.saveEvery,
          RESOLUTION: spec.resolution,
        });
        const qSecrets = shQuote(runCtx.remoteSecretsPath);
        const qOut = shQuote(runCtx.remoteOutputDir);
        const qExit = shQuote(`${runCtx.remoteRunDir}/train.exit`);
        return `#!/usr/bin/env bash
set -euo pipefail
rc_written=0
cleanup() {
  local st=$?
  rm -f ${qSecrets}
  if [ "$rc_written" -eq 0 ]; then
    echo "$st" > ${qExit}
  fi
}
trap cleanup EXIT
export NOVA_DATASET_DIR=${shQuote(runCtx.remoteDatasetDir)}
export NOVA_OUTPUT_DIR=${shQuote(runCtx.remoteOutputDir)}
export NOVA_RUN_DIR=${shQuote(runCtx.remoteRunDir)}
export NOVA_STEPS=${shQuote(String(spec.steps))}
export NOVA_LR=${shQuote(String(spec.learningRate))}
export NOVA_RANK=${shQuote(String(spec.loraRank))}
export NOVA_JOB_NAME=${shQuote(spec.jobName)}
export NOVA_TRIGGER=${shQuote(spec.triggerWord)}
export NOVA_BATCH_SIZE=${shQuote(String(spec.batchSize))}
export NOVA_GRAD_ACCUM=${shQuote(String(spec.gradAccum))}
export NOVA_SAVE_EVERY=${shQuote(String(spec.saveEvery))}
export NOVA_RESOLUTION=${shQuote(String(spec.resolution))}
if [ -f ${qSecrets} ]; then
  chmod 600 ${qSecrets}
  set -a
  source ${qSecrets}
  set +a
  rm -f ${qSecrets}
fi
mkdir -p ${qOut}
set +e
(
  set -euo pipefail
  ${cmd}
)
rc=$?
echo "$rc" > ${qExit}
rc_written=1
exit $rc`;
      },
      parseLogLine: (line) => parseWithCompiledRegex(line, cachedStepRe, cachedLossRe),
    };

    ctx.registry.registerTrainingEngine(engine);
  },
});
