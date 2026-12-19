import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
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

export const BUILTIN_RECIPES: TrainingRecipe[] = [
  {
    id: 'anima-l4-24g',
    engineId: 'nova.engine-headless-lora',
    name: 'Anima LoRA（Colab L4 实测优化）',
    modelArch: 'anima',
    description: '经 Colab L4 22.5 GB 实卡验证（约 7.5s/it），采用 qfloat8 量化与梯度累积 4，稳定低显存',
    recommendedGpu: 'L4',
    minVramGb: 22,
    estimatedSecPerStepL4: 7.5,
    schemaVersion: 1,
    isBuiltin: true,
    defaultConfig: {
      modelNameOrPath: 'circlestone-labs/Anima',
      quantize: true,
      qtype: 'qfloat8',
      quantizeTe: true,
      steps: 2000,
      learningRate: 0.0001,
      loraRank: 32,
      batchSize: 1,
      gradAccum: 4,
      saveEvery: 250,
      resolution: 1024,
      disableSampling: true,
      cacheTextEmbeddings: false,
      optimizer: 'adamw8bit',
      dtype: 'bf16',
    },
    advancedFields: [
      { key: 'modelNameOrPath', label: '底模 Repo / 路径', type: 'text', defaultValue: 'circlestone-labs/Anima' },
      { key: 'optimizer', label: '优化器', type: 'select', defaultValue: 'adamw8bit', options: [{ label: 'AdamW8Bit', value: 'adamw8bit' }, { label: 'Prodigy', value: 'prodigy' }] },
      { key: 'qtype', label: '主干量化', type: 'select', defaultValue: 'qfloat8', options: [{ label: 'qfloat8（推荐）', value: 'qfloat8' }, { label: 'float8', value: 'float8' }] },
    ],
    warnings: ['L4 上 Anima 实测约 7.5 秒/步：1000 步约 2.1 小时，建议按 1500~3000 步规划或分阶段断点续训。'],
  },
  {
    id: 'moss-image-l4-24g',
    engineId: 'nova.engine-headless-lora',
    name: 'MOSS-Image LoRA（L4 防 OOM 预设）',
    modelArch: 'moss_image',
    description: '针对 MOSS-Image 文本编码器显存占用极高的特性，默认开启 cache_text_embeddings 卸载 TE',
    recommendedGpu: 'L4',
    minVramGb: 22,
    estimatedSecPerStepL4: 8.5,
    schemaVersion: 1,
    isBuiltin: true,
    defaultConfig: {
      modelNameOrPath: 'OpenMOSS-Team/MOSS-Image',
      quantize: true,
      qtype: 'qfloat8',
      quantizeTe: true,
      steps: 2000,
      learningRate: 0.0001,
      loraRank: 32,
      batchSize: 1,
      gradAccum: 2,
      saveEvery: 250,
      resolution: 1024,
      disableSampling: true,
      cacheTextEmbeddings: true,
      optimizer: 'adamw8bit',
      dtype: 'bf16',
    },
    advancedFields: [
      { key: 'modelNameOrPath', label: '底模 Repo / 路径', type: 'text', defaultValue: 'OpenMOSS-Team/MOSS-Image' },
      { key: 'optimizer', label: '优化器', type: 'select', defaultValue: 'adamw8bit', options: [{ label: 'AdamW8Bit', value: 'adamw8bit' }] },
    ],
    warnings: ['在 L4 (22.5 GB) 上训练 MOSS-Image 务必保持「缓存文本嵌入 (cache_text_embeddings)」开启以防显存溢出。'],
  },
  {
    id: 'flux1-dev-l4-24g',
    engineId: 'nova.engine-headless-lora',
    name: 'FLUX.1-dev LoRA（L4 24GB 通用预设）',
    modelArch: 'flux',
    description: '经典 FLUX.1-dev qfloat8 量化 LoRA 配方（需在系统设置填写已授权的 HF_TOKEN）',
    recommendedGpu: 'L4',
    minVramGb: 22,
    estimatedSecPerStepL4: 5.2,
    schemaVersion: 1,
    isBuiltin: true,
    defaultConfig: {
      modelNameOrPath: 'black-forest-labs/FLUX.1-dev',
      quantize: true,
      qtype: 'qfloat8',
      quantizeTe: true,
      steps: 2000,
      learningRate: 0.0001,
      loraRank: 16,
      batchSize: 1,
      gradAccum: 1,
      saveEvery: 250,
      resolution: 1024,
      disableSampling: true,
      cacheTextEmbeddings: false,
      optimizer: 'adamw8bit',
      dtype: 'bf16',
    },
    advancedFields: [
      { key: 'modelNameOrPath', label: '底模 Repo / 路径', type: 'text', defaultValue: 'black-forest-labs/FLUX.1-dev' },
    ],
    warnings: ['FLUX.1-dev 为受限底模，请先在「系统设置」填入有访问权限的 HF_TOKEN。'],
  },
];

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function validateRepoUrl(url: string): string {
  const trimmed = url.trim();
  if (!/^https:\/\/[^\s'"`\\;$|&<>()]+$/.test(trimmed)) {
    throw new Error(`非法的训练内核仓库地址（仅支持 https:// 且不可含空白或控制字符）：${url}`);
  }
  return trimmed;
}

export function validateGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    trimmed.endsWith('.lock') ||
    trimmed.endsWith('/')
  ) {
    throw new Error(`非法的 Git 引用（分支/标签/Commit）：${ref}`);
  }
  return trimmed;
}

export function parseHeadlessProgressLine(line: string): TrainProgressEvent | null {
  const lossMatch = line.match(/loss[:=]\s*([0-9]+(?:\.[0-9]+)?(?:e[-+]?\d+)?)/i);
  const speedMatch = line.match(/([0-9]+(?:\.[0-9]+)?\s*(?:s\/it|it\/s))/i);
  // Require training progress context (tqdm %, step keyword, speed, timing bracket, or loss)
  // so dates (2026/12) or shard downloads (1/4) never produce bogus step metrics.
  const hasProgressContext =
    /%\s*\|/.test(line) ||
    /\bstep\b/i.test(line) ||
    Boolean(speedMatch) ||
    Boolean(lossMatch) ||
    /\[\d+:\d+(?::\d+)?</.test(line);
  const stepMatch = hasProgressContext ? line.match(/(?:\bstep\s*[:=]?\s*|\|\s*)?(\d+)\s*\/\s*(\d+)/i) : null;
  if (!stepMatch && !lossMatch) return null;
  const step = stepMatch ? Number(stepMatch[1]) : undefined;
  const totalSteps = stepMatch ? Number(stepMatch[2]) : undefined;
  return {
    step: step !== undefined && Number.isFinite(step) ? step : undefined,
    totalSteps: totalSteps !== undefined && Number.isFinite(totalSteps) && totalSteps > 0 ? totalSteps : undefined,
    loss: lossMatch && Number.isFinite(Number(lossMatch[1])) ? Number(lossMatch[1]) : undefined,
    speedText: speedMatch ? speedMatch[1] : undefined,
  };
}

export function buildHeadlessYamlConfig(
  spec: TrainJobSpec,
  recipe: TrainingRecipe,
  ctx: RemoteTrainContext,
): string {
  const merged = { ...recipe.defaultConfig, ...spec.extraConfig };
  const modelNameOrPath = String(merged.modelNameOrPath || '').trim();
  if (!modelNameOrPath) {
    throw new Error(`配方「${recipe.name}」缺少底模名称或路径（modelNameOrPath）`);
  }
  const doc = {
    job: 'extension',
    config: {
      name: spec.jobName,
      process: [
        {
          type: 'sd_trainer',
          training_folder: ctx.remoteOutputDir,
          device: 'cuda:0',
          trigger_word: spec.triggerWord || undefined,
          network: {
            type: 'lora',
            linear: spec.loraRank,
            linear_alpha: spec.loraRank,
          },
          save: {
            dtype: String(merged.dtype || 'bf16'),
            save_every: spec.saveEvery,
            max_step_saves_to_keep: 4,
          },
          datasets: [
            {
              folder_path: ctx.remoteDatasetDir,
              caption_ext: 'txt',
              resolution: [spec.resolution],
              cache_latents_to_disk: true,
            },
          ],
          train: {
            batch_size: spec.batchSize,
            steps: spec.steps,
            gradient_accumulation_steps: spec.gradAccum,
            train_unet: true,
            train_text_encoder: false,
            gradient_checkpointing: true,
            noise_scheduler: 'flowmatch',
            optimizer: String(merged.optimizer || 'adamw8bit'),
            lr: spec.learningRate,
            dtype: String(merged.dtype || 'bf16'),
            disable_sampling: spec.disableSampling,
            cache_text_embeddings: spec.cacheTextEmbeddings,
          },
          model: {
            name_or_path: modelNameOrPath,
            arch: recipe.modelArch,
            quantize: merged.quantize !== false,
            qtype: String(merged.qtype || 'qfloat8'),
            quantize_te: merged.quantizeTe !== false,
          },
          sample: {
            sample_every: spec.disableSampling ? 999999 : spec.saveEvery,
            width: spec.resolution,
            height: spec.resolution,
            prompts: [],
          },
        },
      ],
    },
  };
  return YAML.stringify(doc);
}

export default defineServerPlugin({
  activate(ctx: PluginContext) {
    const customRecipesFile = path.join(ctx.dataDir, 'custom-recipes.json');

    const loadCustomRecipes = (): TrainingRecipe[] => {
      if (!fs.existsSync(customRecipesFile)) return [];
      try {
        const raw = JSON.parse(fs.readFileSync(customRecipesFile, 'utf8')) as unknown[];
        return raw
          .map((item) => TrainingRecipeSchema.safeParse(item))
          .filter((r) => r.success)
          .map((r) => r.data);
      } catch {
        return [];
      }
    };

    const saveCustomRecipes = (list: TrainingRecipe[]): void => {
      const tmp = `${customRecipesFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
      fs.renameSync(tmp, customRecipesFile);
    };

    const getRepoUrl = (): string =>
      ctx.settings.get<string>('repoUrl', 'https://github.com/ostris/ai-toolkit.git').trim() ||
      'https://github.com/ostris/ai-toolkit.git';
    const getPinnedRef = (): string => ctx.settings.get<string>('pinnedRef', 'main').trim() || 'main';
    const getUvTimeout = (): number => {
      const n = Number(ctx.settings.get<number>('uvTimeoutSec', 300) || 300);
      return Number.isFinite(n) && n >= 10 ? Math.round(n) : 300;
    };

    const engine: TrainingEngine = {
      id: ctx.pluginId,
      displayName: '通用无头 LoRA 引擎（Anima / MOSS-Image / FLUX）',
      description: '云端无头拉取训练内核，不装 Node/UI，支持版本锁定与热导入 JSON 配方',
      getVersionInfo: async () => {
        const ref = getPinnedRef();
        return {
          repoUrl: getRepoUrl(),
          pinnedRef: ref,
          mode: /^[0-9a-f]{7,40}$/i.test(ref) ? 'pinned' : 'branch',
        };
      },
      setPinnedRef: async (ref) => {
        const safeRef = validateGitRef(ref || 'main');
        ctx.settings.set('pinnedRef', safeRef);
      },
      checkUpstreamUpdate: async () => {
        const repoUrl = getRepoUrl();
        const currentRef = getPinnedRef();
        const m = repoUrl.match(/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/|$)/i);
        if (!m) {
          return { currentRef, latestCommit: null, hasUpdate: false, message: '非 GitHub 仓库，跳过自动更新检测' };
        }
        const apiUrl = `https://api.github.com/repos/${m[1]}/${m[2]}/commits/main`;
        const resp = await fetch(apiUrl, {
          headers: { 'User-Agent': 'Nova-Studio-2.0' },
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
          message: latest ? `上游最新 main: ${latest}（${(data.commit?.message || '').split('\n')[0]}）` : '未获取到上游 Commit',
        };
      },
      listRecipes: async () => [...BUILTIN_RECIPES, ...loadCustomRecipes()],
      importRecipe: async (recipe) => {
        const parsed = TrainingRecipeSchema.parse({ ...recipe, engineId: ctx.pluginId, isBuiltin: false });
        if (BUILTIN_RECIPES.some((b) => b.id === parsed.id)) {
          throw new Error(`配方 ID "${parsed.id}" 与官方内置配方冲突，请更换 ID 后重试`);
        }
        const list = loadCustomRecipes().filter((r) => r.id !== parsed.id);
        list.push(parsed);
        saveCustomRecipes(list);
        return parsed;
      },
      deleteRecipe: async (recipeId) => {
        const prev = loadCustomRecipes();
        const next = prev.filter((r) => r.id !== recipeId);
        if (next.length === prev.length) return false;
        saveCustomRecipes(next);
        return true;
      },
      buildInstallScript: (_runCtx, _spec) => {
        const repo = shQuote(validateRepoUrl(getRepoUrl()));
        const ref = shQuote(validateGitRef(getPinnedRef()));
        const uvTimeout = getUvTimeout();
        return `set -euo pipefail
export UV_HTTP_TIMEOUT=${uvTimeout}
if [ ! -d /content/nova_trainer_kernel/.git ]; then
  git clone --depth 1 ${repo} /content/nova_trainer_kernel
fi
cd /content/nova_trainer_kernel
git remote set-url origin ${repo}
git fetch --depth 1 origin ${ref}
git checkout ${ref} || git checkout FETCH_HEAD
python3 - <<'PY'
import sys
sys.path.insert(0, '/content/nova_trainer_kernel')
from manager import detect, env, ffmpeg, spec as spec_mod, uvbin
det = detect.detect()
sp = spec_mod.build_spec(det)
uv = uvbin.ensure_uv()
env.ensure_venv(uv, sp)
ffmpeg.ensure_ffmpeg()
print('[+] 无头训练内核安装完成 (manager.spec.build_spec)')
PY`;
      },
      resolveCheckpointRemoteDir: (spec, runCtx) => `${runCtx.remoteOutputDir}/${spec.jobName}`,
      buildJobFiles: (spec, runCtx): RemoteFilePayload[] => {
        const allRecipes = [...BUILTIN_RECIPES, ...loadCustomRecipes()];
        const recipe = allRecipes.find((r) => r.id === spec.recipeId);
        if (!recipe) {
          throw new Error(`找不到训练配方：${spec.recipeId}`);
        }
        const yamlContent = buildHeadlessYamlConfig(spec, recipe, runCtx);
        return [
          {
            remotePath: `${runCtx.remoteRunDir}/job_config.yaml`,
            content: yamlContent,
            mode: '0644',
          },
        ];
      },
      buildLaunchScript: (_spec, runCtx) => {
        const qSecrets = shQuote(runCtx.remoteSecretsPath);
        const qCfg = shQuote(`${runCtx.remoteRunDir}/job_config.yaml`);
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
if [ -f ${qSecrets} ]; then
  chmod 600 ${qSecrets}
  set -a
  source ${qSecrets}
  set +a
  rm -f ${qSecrets}
fi
cd /content/nova_trainer_kernel
set +e
.venv/bin/python run.py ${qCfg}
rc=$?
echo "$rc" > ${qExit}
rc_written=1
exit $rc`;
      },
      parseLogLine: parseHeadlessProgressLine,
    };

    ctx.registry.registerTrainingEngine(engine);

    ctx.registerRoute({
      method: 'GET',
      path: '/check-update',
      handler: async () => ({ body: await engine.checkUpstreamUpdate!() }),
    });
    ctx.registerRoute({
      method: 'POST',
      path: '/pin-ref',
      handler: async (req) => {
        const body = (req.body ?? {}) as { ref?: string };
        if (!body.ref?.trim()) return { status: 400, body: { ok: false, error: '请填写有效的分支或 Commit' } };
        try {
          await engine.setPinnedRef!(body.ref.trim());
          return { body: { ok: true, versionInfo: await engine.getVersionInfo() } };
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }
      },
    });
  },
});
