import { trainingOptimizers, type OptimizerField } from '@stelaxis/plugin-sdk';
import type { RefinementCtx } from 'zod';

export const optimizerRegistry = trainingOptimizers;
export const optimizerNames = new Set(optimizerRegistry.map(item => item.id));

export const optionName = (key: string) => key === 'min_8bit_size'
  ? 'min8bitSize' : key.replace(/_([a-z])/gu, (_, letter: string) => letter.toUpperCase());

const positiveKeys = new Set(['minLr','maxLr','eps','clipThreshold','d0','dCoef','preconditionFrequency']);
const ratioKeys = new Set(['beta2','beta3','betas']);
const reserved = new Set(['params','lr','weightDecay','initialLr','stelaxisBaseLr','externalWarmupSteps']);

function numberFits(value: unknown, field: OptimizerField) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (field.integer && !Number.isSafeInteger(value)) return false;
  if (field.min !== undefined && value < field.min || field.max !== undefined && value > field.max) return false;
  if (positiveKeys.has(field.key) && value <= 0 || ratioKeys.has(field.key) && value >= 1) return false;
  return field.key !== 'decayRate' || value < 0;
}

function matches(value: unknown, field: OptimizerField, type: string) {
  if (field.kind === 'boolean') return typeof value === 'boolean';
  if (field.kind === 'number') return numberFits(value, field);
  const three = ['came','ademamix','ademamix8bit'].includes(type) && field.key === 'betas';
  return Array.isArray(value) && (value.length === 2 || three && value.length === 3)
    && value.every(n => numberFits(n, field));
}

function validExtra(value: unknown) {
  return value === null || typeof value === 'boolean' || typeof value === 'string' ||
    typeof value === 'number' && Number.isFinite(value) ||
    Array.isArray(value) && value.length <= 16 && value.every(n => typeof n === 'number' && Number.isFinite(n));
}

export function validateOptimizerArgs(cfg: { type:string; args:Record<string,unknown> }, ctx: RefinementCtx) {
  const opt = optimizerRegistry.find(row => row.id === cfg.type);
  const args = new Map<string,unknown>();
  const issue = (key:string,message:string) => ctx.addIssue({code:'custom',path:['args',key],message});
  for (const [raw,val] of Object.entries(cfg.args)) {
    const key = optionName(raw);
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/u.test(raw) || reserved.has(key) || args.has(key)) {
      issue(raw,'参数重复、名称无效或覆盖了主学习率与参数组');
      continue;
    }
    const field = opt?.fields.find(f => f.key === key);
    if (field ? !matches(val,field,cfg.type) : !validExtra(val)) issue(raw,'优化器参数类型或范围无效');
    args.set(key,val);
  }
  const min = args.get('minLr'), max = args.get('maxLr');
  if (typeof min === 'number' && typeof max === 'number' && min > max) issue('maxLr','最高学习率不能低于最低学习率');
  const betas = args.get('betas');
  if (Array.isArray(betas) && betas.length === 3 && args.has('beta3')) issue('beta3','第三个动量系数已在 betas 中填写');
  if (cfg.type === 'sgd' && args.get('nesterov') && (!(Number(args.get('momentum')) > 0) || args.get('dampening'))) {
    issue('nesterov','Nesterov 需要正动量和零阻尼');
  }
  if (cfg.type === 'adafactor' && args.get('warmupInit') && !args.get('relativeStep')) {
    issue('warmupInit','Adafactor 内部预热需要同时启用相对步长');
  }
  if (cfg.type === 'automagic3' && args.get('fused')) issue('fused','梯度累积和裁剪需要在更新参数之前完成');
}
