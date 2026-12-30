import { z } from 'zod';
import { configTree, count, identifier, required } from './fields.js';
import { parseTrainConfig, StelaxisTrainConfigSchema, type StelaxisTrainConfig } from './schema.js';
import { applyFormPatch } from './serializers.js';

export const PARAM_GROUPS = {
  basic: [
    'jobName', 'outputFormat', 'seed', 'deterministic', 'triggerWord', 'modelPackId',
    'modelOverridePath', 'assets', 'packOptions', 'horizonMode', 'steps', 'epochs',
    'batchSize', 'gradAccum', 'resumeStatePath', 'initWeightsPath',
  ],
  network_data: ['network', 'bucketing', 'caching'],
  optim_loss: ['optimizer', 'scheduler', 'diffusion'],
  memory_speed: ['runtime'],
  sample_save: ['sampling', 'saving'],
  hooks: ['hooks', 'extraArgs', 'scriptMode'],
} as const;
export type ParamGroup = keyof typeof PARAM_GROUPS;
const groupNames = z.enum(['basic', 'network_data', 'optim_loss', 'memory_speed', 'sample_save', 'hooks']);
const metadata = {
  id: required, name: required.max(48), createdAt: count, updatedAt: count,
};
const presetHeader = z.object(metadata).strict();
export type PresetHeader = z.infer<typeof presetHeader>;

export const FullTrainPresetSchema = configTree.pipe(z.object({
  ...metadata,
  mode: z.enum(['engine', 'script']),
  modelPackId: identifier.optional(),
  defaultHardware: required.optional(),
  config: z.record(z.unknown()),
}).strict().superRefine((preset, ctx) => {
  const data = preset.config;
  if (Object.hasOwn(data, 'rawOverride') || Object.hasOwn(data, 'datasets') || Object.hasOwn(data, 'validationDataset')) {
    ctx.addIssue({ code: 'custom', path: ['config'], message: '整套预设不能包含数据集或源码锁' });
    return;
  }
  if (('mode' in data && data.mode !== preset.mode) ||
      (preset.modelPackId && (preset.mode !== 'engine' || (data.modelPackId && preset.modelPackId !== data.modelPackId)))) {
    ctx.addIssue({ code: 'custom', path: ['mode'], message: '预设模式或模型标识与配置不一致' });
    return;
  }
  const parsed = StelaxisTrainConfigSchema.safeParse(payload(preset));
  if (!parsed.success) {
    for (const issue of parsed.error.issues) ctx.addIssue({
      code: 'custom', path: ['config', ...issue.path], message: '预设字段无效',
    });
  }
}));
export type FullTrainPreset = z.infer<typeof FullTrainPresetSchema>;

function payload({ mode, modelPackId, config }: { mode: string; modelPackId?: string; config: Record<string, unknown> }) {
  return { ...config, mode, ...(modelPackId ? { modelPackId } : {}) };
}

export const ParamGroupPresetSchema = configTree.pipe(z.object({
  ...metadata, group: groupNames, patch: z.record(z.unknown()),
}).strict().superRefine(({ group, patch }, ctx) => {
  const permitted = new Set<string>(PARAM_GROUPS[group]);
  const keys = Object.keys(patch);
  if (!keys.length || keys.some((key) => !permitted.has(key))) {
    ctx.addIssue({ code: 'custom', path: ['patch'], message: '参数组为空或包含其他标签页字段' });
    return;
  }
  // Validate without persisting defaults. Only fields explicitly present in the patch will be merged.
  const sample = 'scriptMode' in patch
    ? { mode: 'script', ...patch }
    : { mode: 'engine', modelPackId: 'preset', ...patch };
  const parsed = StelaxisTrainConfigSchema.safeParse(sample);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) ctx.addIssue({
      code: 'custom', path: ['patch', ...issue.path], message: '参数组字段无效',
    });
  }
}));
export type ParamGroupPreset = z.infer<typeof ParamGroupPresetSchema>;

export function createFullTrainPreset(
  current: StelaxisTrainConfig, header: PresetHeader, defaultHardware?: string,
): FullTrainPreset {
  const { datasets: _omitData, rawOverride: _omitRaw, ...config } = parseTrainConfig(current);
  if ('validationDataset' in config) Reflect.deleteProperty(config, 'validationDataset');
  return FullTrainPresetSchema.parse({
    ...header, mode: config.mode,
    ...(config.mode === 'engine' ? { modelPackId: config.modelPackId } : {}),
    ...(defaultHardware ? { defaultHardware } : {}), config: structuredClone(config),
  });
}

export function applyFullTrainPreset(current: StelaxisTrainConfig, input: unknown): StelaxisTrainConfig {
  if (current.rawOverride.locked) throw new Error('源码已锁定，预设不可写入');
  const preset = FullTrainPresetSchema.parse(input);
  if (current.mode !== preset.mode) throw new Error('预设与当前草稿模式不同');
  return parseTrainConfig({ ...structuredClone(payload(preset)), datasets: structuredClone(current.datasets),
    ...(current.mode === 'engine' ? {validationDataset: current.validationDataset} : {}) });
}

export function createParamGroupPreset(
  current: StelaxisTrainConfig, group: ParamGroup, header: PresetHeader,
): ParamGroupPreset {
  const config = parseTrainConfig(current);
  const keys = new Set<string>(PARAM_GROUPS[group]);
  const patch = Object.fromEntries(Object.entries(config).filter(([key]) => keys.has(key)));
  return ParamGroupPresetSchema.parse({ ...header, group, patch: structuredClone(patch) });
}

export function applyParamGroupPreset(current: StelaxisTrainConfig, input: unknown): StelaxisTrainConfig {
  const preset = ParamGroupPresetSchema.parse(input);
  return applyFormPatch(current, structuredClone(preset.patch));
}
