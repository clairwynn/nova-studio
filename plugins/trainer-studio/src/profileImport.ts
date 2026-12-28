import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ModelProfileSchema,
  VALID_GPU_TIERS,
  type GpuTier,
  type ModelProfile,
} from '@stelaxis/plugin-sdk';
import { validateProfileAssets } from './urlGuard.js';
import { assertNoForbiddenKeys, decodeStrictUtf8, parseYamlOrJson } from './yamlParser.js';

const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const GPU_TIER_SET: ReadonlySet<string> = new Set(VALID_GPU_TIERS);
const KNOWN_BUILTIN_PROFILE_IDS: ReadonlySet<string> = new Set([
  'krea2', 'anima', 'moss_image', 'flux1_dev', 'sdxl_illustrious', 'dit_generic',
  'anima-l4-24g', 'moss-image-l4-24g', 'flux1-dev-l4-24g', 'custom-script-default',
]);

export interface UserTrainingPreset {
  id: string;
  name: string;
  engineId: string;
  profileId: string;
  hardware?: GpuTier;
  config: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface UserPresetInput {
  id?: string;
  name: string;
  engineId: string;
  profileId: string;
  hardware?: GpuTier;
  config: Record<string, unknown>;
}

export interface UserPresetStore {
  readonly filePath: string;
  list(): UserTrainingPreset[];
  save(rawInput: unknown): UserTrainingPreset;
  remove(id: string): boolean;
  isDegraded(): boolean;
  getReadError(): string | null;
}

export function isSafeEntityId(id: string): boolean {
  return SAFE_ID_RE.test(id) && !id.includes('..');
}

const isPlainRecord = (val: unknown): val is Record<string, unknown> =>
  Boolean(val) && typeof val === 'object' && !Array.isArray(val);

export function parseModelProfileInput(
  raw: unknown,
  opts?: { builtinIds?: ReadonlySet<string> },
): ModelProfile {
  let candidate: unknown;
  if (typeof raw === 'string' || raw instanceof Uint8Array) {
    candidate = parseYamlOrJson(raw);
  } else if (isPlainRecord(raw)) {
    assertNoForbiddenKeys(raw);
    candidate = raw;
  } else {
    throw new Error('模型画像必须为 JSON 对象、JSON 文本或 YAML 文本');
  }

  if (!isPlainRecord(candidate)) throw new Error('模型画像根节点必须为对象');
  const parsed = ModelProfileSchema.safeParse(candidate);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const loc = first?.path?.length ? `${first.path.join('.')}: ` : '';
    throw new Error(`模型画像校验失败（${loc}${first?.message ?? '格式无效'}）`);
  }

  const profile = parsed.data;
  if (!isSafeEntityId(profile.id)) throw new Error(`非法的模型画像 ID：${profile.id}`);
  if (KNOWN_BUILTIN_PROFILE_IDS.has(profile.id) || opts?.builtinIds?.has(profile.id)) {
    throw new Error(`模型画像 ID "${profile.id}" 与内置画像冲突，禁止覆盖内置 ID`);
  }

  validateProfileAssets(profile.assets);
  const defaultQuant = profile.defaults.quantizeMode.trim();
  if (!defaultQuant) throw new Error('模型画像默认量化模式不能为空');
  if (
    defaultQuant.toLowerCase() !== 'none' &&
    (!profile.capabilities.supportsQuantize || !profile.capabilities.quantizeModes.includes(defaultQuant))
  ) {
    throw new Error(`模型画像默认量化模式 "${defaultQuant}" 不在支持列表内`);
  }
  return { ...profile, isBuiltin: false };
}

export function validateUserPresetInput(raw: unknown): UserPresetInput {
  if (!isPlainRecord(raw)) throw new Error('预设载荷必须为 JSON 对象');
  assertNoForbiddenKeys(raw);
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > 60) throw new Error('预设名称必须为 1–60 个字符');
  const engineId = typeof raw.engineId === 'string' ? raw.engineId.trim() : '';
  if (!engineId) throw new Error('预设缺少 engineId');
  const profileId = typeof raw.profileId === 'string' ? raw.profileId.trim() : '';
  if (!profileId) throw new Error('预设缺少 profileId');

  let id: string | undefined;
  if (raw.id !== undefined && raw.id !== '') {
    if (typeof raw.id !== 'string' || !isSafeEntityId(raw.id.trim())) {
      throw new Error('预设 ID 仅允许小写字母、数字及 ._-（长度 2–64 且不含 ..）');
    }
    id = raw.id.trim();
  }
  let hardware: GpuTier | undefined;
  if (raw.hardware !== undefined && raw.hardware !== '') {
    if (typeof raw.hardware !== 'string' || !GPU_TIER_SET.has(raw.hardware)) {
      throw new Error(`无效的目标显卡档位：${String(raw.hardware)}`);
    }
    hardware = raw.hardware as GpuTier;
  }
  if (!isPlainRecord(raw.config)) throw new Error('预设缺少有效的 config 参数对象');
  assertNoForbiddenKeys(raw.config);
  return { id, name, engineId, profileId, hardware, config: structuredClone(raw.config) };
}

function parsePersistedPreset(raw: unknown): UserTrainingPreset | null {
  if (!isPlainRecord(raw)) return null;
  try {
    const v = validateUserPresetInput(raw);
    if (!v.id) return null;
    const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now();
    const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt;
    return { ...v, id: v.id, createdAt, updatedAt };
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function slugifyPresetId(name: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/\.{2,}/g, '-').slice(0, 40);
  const suffix = crypto.randomBytes(3).toString('hex');
  return base.length >= 2 ? `${base}-${suffix}` : `preset-${suffix}`;
}

export function createUserPresetStore(dataDir: string): UserPresetStore {
  const filePath = path.join(dataDir, 'user-presets.json');
  let lastGood: UserTrainingPreset[] = [];
  let degradedError: string | null = null;

  const readState = (): { items: UserTrainingPreset[]; writable: boolean; error: string | null } => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(filePath);
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if (code === 'ENOENT') {
        lastGood = [];
        degradedError = null;
        return { items: [], writable: true, error: null };
      }
      degradedError = `读取 user-presets.json 元信息失败：${err instanceof Error ? err.message : String(err)}`;
      return { items: lastGood.map((p) => structuredClone(p)), writable: false, error: degradedError };
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      degradedError = 'user-presets.json 为符号链接或非普通文件，已只读降级保护';
      return { items: lastGood.map((p) => structuredClone(p)), writable: false, error: degradedError };
    }
    try {
      const parsed = JSON.parse(decodeStrictUtf8(fs.readFileSync(filePath))) as unknown;
      if (!Array.isArray(parsed)) throw new Error('根节点必须为数组');
      const items: UserTrainingPreset[] = [];
      for (const entry of parsed) {
        const valid = parsePersistedPreset(entry);
        if (!valid) throw new Error('包含损坏或非法格式的预设条目');
        items.push(valid);
      }
      lastGood = items.map((p) => structuredClone(p));
      degradedError = null;
      return { items, writable: true, error: null };
    } catch (err) {
      degradedError = `user-presets.json 读取或解析失败（已只读降级保留旧数据）：${err instanceof Error ? err.message : String(err)}`;
      return { items: lastGood.map((p) => structuredClone(p)), writable: false, error: degradedError };
    }
  };

  return {
    filePath,
    list: () => readState().items,
    save: (rawInput) => {
      const validated = validateUserPresetInput(rawInput);
      const state = readState();
      if (!state.writable) throw new Error(`拒绝写入用户预设以保护原文件：${state.error ?? '文件处于损坏降级态'}`);
      const now = Date.now();
      const id = validated.id ?? slugifyPresetId(validated.name);
      const existing = state.items.find((p) => p.id === id);
      const record: UserTrainingPreset = { ...validated, id, createdAt: existing?.createdAt ?? now, updatedAt: now };
      const next = [...state.items.filter((p) => p.id !== id), record];
      writeJsonAtomic(filePath, next);
      lastGood = next.map((p) => structuredClone(p));
      return structuredClone(record);
    },
    remove: (id) => {
      if (!isSafeEntityId(id)) return false;
      const state = readState();
      if (!state.writable) throw new Error(`拒绝修改用户预设以保护原文件：${state.error ?? '文件处于损坏降级态'}`);
      const next = state.items.filter((p) => p.id !== id);
      if (next.length === state.items.length) return false;
      writeJsonAtomic(filePath, next);
      lastGood = next.map((p) => structuredClone(p));
      return true;
    },
    isDegraded: () => degradedError !== null,
    getReadError: () => degradedError,
  };
}
