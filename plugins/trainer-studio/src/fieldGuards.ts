export const MAX_SEED = 2_147_483_647;
export const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
export const DTYPE_SET: ReadonlySet<string> = new Set(['bf16', 'fp16', 'fp32']);

export type SeedParseResult =
  | { status: 'empty' }
  | { status: 'valid'; value: number }
  | { status: 'invalid' };

export function parseSeedInput(raw: unknown): SeedParseResult {
  if (raw === undefined || raw === null || raw === '') return { status: 'empty' };
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0 || raw > MAX_SEED) return { status: 'invalid' };
    return { status: 'valid', value: raw === 0 ? 0 : raw };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return { status: 'invalid' };
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_SEED) return { status: 'invalid' };
    return { status: 'valid', value: n === 0 ? 0 : n };
  }
  return { status: 'invalid' };
}

export function checkSafeOptionalString(
  raw: unknown,
  fieldName: string,
): { ok: true; value?: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined };
  if (typeof raw !== 'string') return { ok: false, error: `参数 ${fieldName} 必须为字符串` };
  if (CONTROL_CHAR_RE.test(raw)) return { ok: false, error: `参数 ${fieldName} 包含非法控制字符` };
  const trimmed = raw.trim();
  return { ok: true, value: trimmed || undefined };
}

export function validateRawQuantizeTypes(raw: Record<string, unknown>): string | null {
  const hasOwn = (k: string) => Object.prototype.hasOwnProperty.call(raw, k);
  if (hasOwn('quantize') && raw.quantize !== undefined && typeof raw.quantize !== 'boolean') {
    return '量化开关 quantize 必须为布尔值';
  }
  for (const k of ['quantizeMode', 'qtype'] as const) {
    if (hasOwn(k) && raw[k] !== undefined) {
      if (typeof raw[k] !== 'string' || !raw[k].trim() || CONTROL_CHAR_RE.test(raw[k])) {
        return `量化模式 ${k} 必须为有效的非空字符串`;
      }
    }
  }
  return null;
}

export function validateStartTopLevelFields(input: Record<string, unknown>): string | null {
  for (const bk of ['quantize', 'cacheTextEmbeddings', 'gradientCheckpointing', 'disableSampling'] as const) {
    if (input[bk] !== undefined && typeof input[bk] !== 'boolean') {
      return `参数 ${bk} 必须为布尔值`;
    }
  }
  if (input.quantizeMode !== undefined) {
    if (typeof input.quantizeMode !== 'string' || !input.quantizeMode.trim() || CONTROL_CHAR_RE.test(input.quantizeMode)) {
      return '量化模式 quantizeMode 必须为有效的非空字符串';
    }
  }
  for (const sk of ['optimizer', 'scheduler', 'modelNameOrPath', 'resumeCheckpointPath'] as const) {
    const checked = checkSafeOptionalString(input[sk], sk);
    if (!checked.ok) return checked.error;
  }
  if (input.dtype !== undefined && input.dtype !== null && input.dtype !== '') {
    if (typeof input.dtype !== 'string' || !DTYPE_SET.has(input.dtype.trim())) {
      return `不支持的精度类型 dtype：${String(input.dtype)}`;
    }
  }
  return null;
}

export interface StartExtraValidationInput {
  seed?: number;
  quantize?: boolean;
  quantizeMode?: string;
  cacheTextEmbeddings?: boolean;
  gradientCheckpointing?: boolean;
  disableSampling?: boolean;
  resumeCheckpointPath?: string;
  extraConfig: Record<string, unknown>;
}

export function validateStartExtraConfig(payload: StartExtraValidationInput): string | null {
  const ec = payload.extraConfig;
  for (const bk of ['disableSampling', 'cacheTextEmbeddings', 'gradientCheckpointing', 'quantize'] as const) {
    if (ec[bk] !== undefined) {
      if (typeof ec[bk] !== 'boolean') return `extraConfig.${bk} 必须为布尔值`;
      if (payload[bk] !== undefined && ec[bk] !== payload[bk]) {
        return `参数 ${bk} 与 extraConfig.${bk} 存在冲突`;
      }
    }
  }
  if (ec.quantizeTe !== undefined && typeof ec.quantizeTe !== 'boolean') {
    return 'extraConfig.quantizeTe 必须为布尔值';
  }
  for (const qk of ['quantizeMode', 'qtype'] as const) {
    if (ec[qk] !== undefined) {
      if (typeof ec[qk] !== 'string' || !ec[qk].trim() || CONTROL_CHAR_RE.test(ec[qk])) {
        return `extraConfig.${qk} 必须为有效的非空字符串`;
      }
    }
  }
  if (
    typeof ec.quantizeMode === 'string' &&
    payload.quantizeMode !== undefined &&
    ec.quantizeMode.trim() !== payload.quantizeMode
  ) {
    return '参数 quantizeMode 与 extraConfig.quantizeMode 存在冲突';
  }
  if (ec.seed !== undefined && ec.seed !== null && ec.seed !== '') {
    const parsed = parseSeedInput(ec.seed);
    if (parsed.status === 'invalid') return '随机种子 seed 需为 0–2147483647 之间的整数';
    if (payload.seed !== undefined && parsed.status === 'valid' && parsed.value !== payload.seed) {
      return '参数 seed 与 extraConfig.seed 存在冲突';
    }
  }
  if (ec.dtype !== undefined && ec.dtype !== null && ec.dtype !== '') {
    if (typeof ec.dtype !== 'string' || !DTYPE_SET.has(ec.dtype.trim())) {
      return `extraConfig.dtype 不受支持：${String(ec.dtype)}`;
    }
  }
  for (const sk of ['optimizer', 'scheduler', 'noiseScheduler', 'modelNameOrPath', 'resumeCheckpointPath'] as const) {
    const checked = checkSafeOptionalString(ec[sk], `extraConfig.${sk}`);
    if (!checked.ok) return checked.error;
  }
  if (
    typeof ec.resumeCheckpointPath === 'string' &&
    ec.resumeCheckpointPath.trim() &&
    payload.resumeCheckpointPath &&
    ec.resumeCheckpointPath.trim() !== payload.resumeCheckpointPath
  ) {
    return '参数 resumeCheckpointPath 与 extraConfig.resumeCheckpointPath 存在冲突';
  }
  return null;
}
