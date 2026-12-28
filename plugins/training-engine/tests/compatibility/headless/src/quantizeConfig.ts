import type { ModelProfile, TrainingRecipe } from '@stelaxis/plugin-sdk';

export interface ResolvedQuantizeConfig {
  quantize: boolean;
  quantizeMode: string;
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function readOptionalNonEmptyMode(
  src: Record<string, unknown>,
  key: 'quantizeMode' | 'qtype',
  label: string,
): string | undefined {
  if (!hasOwn(src, key) || src[key] === undefined) return undefined;
  const raw = src[key];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`${label}的量化参数 ${key} 必须为非空字符串`);
  }
  return raw.trim();
}

function readOptionalQuantizeBool(src: Record<string, unknown>, label: string): boolean | undefined {
  if (!hasOwn(src, 'quantize') || src.quantize === undefined) return undefined;
  const raw = src.quantize;
  if (typeof raw !== 'boolean') {
    throw new Error(`${label}的量化开关 quantize 必须为布尔值`);
  }
  return raw;
}

function pickModeFromAliases(
  qm: string | undefined,
  qt: string | undefined,
  defaultMode: string,
  label: string,
): string {
  if (qm !== undefined && qt !== undefined) {
    if (qm === qt) return qm;
    if (qm === defaultMode && qt !== defaultMode) return qt;
    if (qt === defaultMode && qm !== defaultMode) return qm;
    throw new Error(`${label}的量化配置冲突：quantizeMode="${qm}" 与旧别名 qtype="${qt}" 不一致`);
  }
  if (qm !== undefined) return qm;
  if (qt !== undefined) return qt;
  return defaultMode;
}

export function getDefaultProfileQuantize(profile: ModelProfile): ResolvedQuantizeConfig {
  const rawDefault = profile.defaults.quantizeMode.trim();
  if (!rawDefault) {
    throw new Error(`模型画像「${profile.name}」默认量化模式不能为空`);
  }
  if (rawDefault.toLowerCase() === 'none') {
    return { quantize: false, quantizeMode: 'none' };
  }
  if (!profile.capabilities.supportsQuantize) {
    throw new Error(`模型画像「${profile.name}」默认量化模式 "${rawDefault}" 不在支持列表（none）`);
  }
  if (!profile.capabilities.quantizeModes.includes(rawDefault)) {
    const supported = profile.capabilities.quantizeModes.join(', ') || 'none';
    throw new Error(`模型画像「${profile.name}」默认量化模式 "${rawDefault}" 不在支持列表（${supported}）`);
  }
  return { quantize: true, quantizeMode: rawDefault };
}

export function resolveProfileQuantize(
  profile: ModelProfile,
  config?: Record<string, unknown>,
): ResolvedQuantizeConfig {
  const src = config ?? {};
  const label = `模型画像「${profile.name}」`;
  const defaultQuant = getDefaultProfileQuantize(profile);
  const qm = readOptionalNonEmptyMode(src, 'quantizeMode', label);
  const qt = readOptionalNonEmptyMode(src, 'qtype', label);
  const quantizeFlag = readOptionalQuantizeBool(src, label);
  const requested = pickModeFromAliases(qm, qt, defaultQuant.quantizeMode, label);
  const isNone = requested.toLowerCase() === 'none';

  if (isNone) {
    if (!profile.capabilities.supportsQuantize && quantizeFlag === true) {
      throw new Error(`${label}不支持主干量化（支持模式：none）`);
    }
    return { quantize: false, quantizeMode: 'none' };
  }

  if (
    !profile.capabilities.supportsQuantize ||
    !profile.capabilities.quantizeModes.includes(requested)
  ) {
    const supported = profile.capabilities.supportsQuantize
      ? profile.capabilities.quantizeModes.join(', ') || 'none'
      : 'none';
    throw new Error(`${label}不支持量化模式 "${requested}"（支持模式：${supported}）`);
  }

  if (quantizeFlag === false) {
    if (!defaultQuant.quantize && requested !== defaultQuant.quantizeMode) {
      return { quantize: true, quantizeMode: requested };
    }
    return { quantize: false, quantizeMode: 'none' };
  }

  return { quantize: true, quantizeMode: requested };
}

export function resolveLegacyRecipeQuantize(
  recipe: TrainingRecipe,
  extraConfig?: Record<string, unknown>,
): ResolvedQuantizeConfig {
  const label = `配方「${recipe.name}」`;
  const defaults = recipe.defaultConfig ?? {};
  const defaultQm =
    typeof defaults.quantizeMode === 'string' && defaults.quantizeMode.trim()
      ? defaults.quantizeMode.trim()
      : undefined;
  const defaultQt =
    typeof defaults.qtype === 'string' && defaults.qtype.trim() ? defaults.qtype.trim() : undefined;
  const defaultMode = defaultQm ?? defaultQt ?? 'qfloat8';
  const defaultQuantize = defaults.quantize !== false && defaultMode.toLowerCase() !== 'none';

  const src = extraConfig ?? {};
  const qm = readOptionalNonEmptyMode(src, 'quantizeMode', label);
  const qt = readOptionalNonEmptyMode(src, 'qtype', label);
  const quantizeFlag = readOptionalQuantizeBool(src, label);
  const requested = pickModeFromAliases(qm, qt, defaultMode, label);
  const isNone = requested.toLowerCase() === 'none';

  if (isNone) {
    return { quantize: false, quantizeMode: 'none' };
  }
  if (quantizeFlag === false) {
    if (!defaultQuantize && requested !== defaultMode) {
      return { quantize: true, quantizeMode: requested };
    }
    return { quantize: false, quantizeMode: 'none' };
  }
  if (quantizeFlag === undefined && !defaultQuantize && requested === defaultMode) {
    return { quantize: false, quantizeMode: 'none' };
  }
  return { quantize: true, quantizeMode: requested };
}
