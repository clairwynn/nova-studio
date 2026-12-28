import fs from 'node:fs';
import { TrainingRecipeSchema, type TrainingRecipe } from '@stelaxis/plugin-sdk';
import {
  isBuiltinProfileId,
  type ProfileDiagnosticCode,
  type ProfileLoadDiagnostic,
} from './profileCatalog.js';

export type LegacyRecipesDiskStatus = 'missing' | 'ok' | 'partial_invalid' | 'read_error';

export type StrictUtf8ReadResult =
  | { ok: true; text: string }
  | { ok: false; kind: 'enoent' }
  | { ok: false; kind: 'read_error'; error: unknown }
  | { ok: false; kind: 'invalid_utf8'; error: unknown };

export interface LegacyRecipesLoadResult {
  status: LegacyRecipesDiskStatus;
  writable: boolean;
  blockReason?: string;
  items: TrainingRecipe[];
  diagnostics: ProfileLoadDiagnostic[];
  nextLastGood: TrainingRecipe[];
}

export function safeDiskMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200) || '未知错误';
}

export function getFsErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return undefined;
}

export function safeFsCode(err: unknown): string {
  return getFsErrorCode(err) ?? 'IO_ERROR';
}

export function isDefinitelyMissing(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return false;
  } catch (err) {
    return getFsErrorCode(err) === 'ENOENT';
  }
}

export function readUtf8FileStrict(filePath: string): StrictUtf8ReadResult {
  let rawBytes: Buffer;
  try {
    rawBytes = fs.readFileSync(filePath);
  } catch (err) {
    return getFsErrorCode(err) === 'ENOENT'
      ? { ok: false, kind: 'enoent' }
      : { ok: false, kind: 'read_error', error: err };
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(rawBytes);
    return { ok: true, text };
  } catch (err) {
    return { ok: false, kind: 'invalid_utf8', error: err };
  }
}

function makeLegacyDiag(
  code: ProfileDiagnosticCode,
  message: string,
  preservedLastGood: boolean,
  profileId?: string,
): ProfileLoadDiagnostic {
  return {
    source: 'custom_recipes',
    fileName: 'custom-recipes.json',
    ...(profileId !== undefined ? { profileId } : {}),
    code,
    message,
    preservedLastGood,
    detectedAt: Date.now(),
  };
}

export function scanLegacyRecipesFile(
  customRecipesFile: string,
  lastGoodRecipes: readonly TrainingRecipe[],
): LegacyRecipesLoadResult {
  const missingResult = (): LegacyRecipesLoadResult => ({
    status: 'missing',
    writable: true,
    items: [],
    diagnostics: [],
    nextLastGood: [],
  });

  const preserveLast = (code: ProfileDiagnosticCode, message: string): LegacyRecipesLoadResult => ({
    status: 'read_error',
    writable: false,
    blockReason: message,
    items: lastGoodRecipes.map((r) => structuredClone(r)),
    diagnostics: [makeLegacyDiag(code, message, lastGoodRecipes.length > 0)],
    nextLastGood: lastGoodRecipes.map((r) => structuredClone(r)),
  });

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(customRecipesFile);
  } catch (err) {
    return getFsErrorCode(err) === 'ENOENT'
      ? missingResult()
      : preserveLast('read_error', `读取 custom-recipes.json 失败（${safeFsCode(err)}）`);
  }
  if (stat.isSymbolicLink()) return preserveLast('symlink_rejected', '拒绝加载符号链接 custom-recipes.json');
  if (!stat.isFile()) return preserveLast('read_error', 'custom-recipes.json 不是常规文件');

  const readResult = readUtf8FileStrict(customRecipesFile);
  if (!readResult.ok) {
    if (readResult.kind === 'enoent') return missingResult();
    if (readResult.kind === 'invalid_utf8') {
      return preserveLast(
        'invalid_utf8',
        `custom-recipes.json 包含非法 UTF-8 字节序列：${safeDiskMessage(readResult.error)}`,
      );
    }
    return preserveLast('read_error', `读取 custom-recipes.json 失败（${safeFsCode(readResult.error)}）`);
  }
  const rawText = readResult.text;

  let raw: unknown;
  try {
    raw = JSON.parse(rawText) as unknown;
  } catch (err) {
    return preserveLast('invalid_json', `custom-recipes.json JSON 损坏：${safeDiskMessage(err)}`);
  }
  if (!Array.isArray(raw)) {
    return preserveLast('invalid_custom_recipes', 'custom-recipes.json 格式非法（须为 JSON 数组）');
  }

  const valid: TrainingRecipe[] = [];
  const seenIds = new Set<string>();
  const diagnostics: ProfileLoadDiagnostic[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const res = TrainingRecipeSchema.safeParse(raw[i]);
    if (!res.success) {
      diagnostics.push(
        makeLegacyDiag('invalid_custom_recipes', `custom-recipes.json 第 ${i + 1} 项 Schema 校验失败`, false),
      );
      continue;
    }
    if (isBuiltinProfileId(res.data.id)) {
      diagnostics.push(
        makeLegacyDiag(
          'builtin_id_collision',
          `custom-recipes.json 配方 "${res.data.id}" 与官方内置 ID 冲突`,
          false,
          res.data.id,
        ),
      );
      continue;
    }
    if (seenIds.has(res.data.id)) {
      diagnostics.push(
        makeLegacyDiag(
          'invalid_custom_recipes',
          `custom-recipes.json 存在重复配方 ID "${res.data.id}"`,
          false,
          res.data.id,
        ),
      );
      continue;
    }
    seenIds.add(res.data.id);
    valid.push({ ...res.data, isBuiltin: false });
  }

  if (diagnostics.length > 0) {
    return {
      status: 'partial_invalid',
      writable: false,
      blockReason: `custom-recipes.json 存在 ${diagnostics.length} 条异常配方项（${diagnostics[0]!.message}）`,
      items: valid.map((r) => structuredClone(r)),
      diagnostics,
      nextLastGood: valid.map((r) => structuredClone(r)),
    };
  }

  return {
    status: 'ok',
    writable: true,
    items: valid.map((r) => structuredClone(r)),
    diagnostics: [],
    nextLastGood: valid.map((r) => structuredClone(r)),
  };
}
