import fs from 'node:fs';
import path from 'node:path';
import {
  ModelProfileSchema,
  type ModelProfile,
} from '@stelaxis/plugin-sdk';
import {
  isDefinitelyMissing,
  readUtf8FileStrict,
  safeDiskMessage,
  safeFsCode,
  scanLegacyRecipesFile,
  type LegacyRecipesDiskStatus,
  type LegacyRecipesLoadResult,
  type StrictUtf8ReadResult,
} from './legacyRecipesLoader.js';
import {
  isBuiltinProfileId,
  isSafeProfileId,
  prepareValidatedProfile,
  type ProfileDiagnosticCode,
  type ProfileLoadDiagnostic,
  type ValidatedProfileEntry,
} from './profileCatalog.js';
import { getDefaultProfileQuantize } from './quantizeConfig.js';

export {
  isDefinitelyMissing,
  readUtf8FileStrict,
  scanLegacyRecipesFile,
  type LegacyRecipesDiskStatus,
  type LegacyRecipesLoadResult,
  type StrictUtf8ReadResult,
};

export interface DiskLoadResult<T> {
  items: T[];
  diagnostics: ProfileLoadDiagnostic[];
}

function formatZodSummary(issues: readonly { path: (string | number)[]; message: string }[]): string {
  const first = issues[0];
  if (!first) return '结构不符合 ModelProfile v2 规范';
  const loc = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
  return `${loc}${first.message}`.replace(/[\r\n\t]+/g, ' ').slice(0, 160);
}

function makeDiag(input: Omit<ProfileLoadDiagnostic, 'detectedAt'>): ProfileLoadDiagnostic {
  return { ...input, detectedAt: Date.now() };
}

function cloneEntry(entry: ValidatedProfileEntry): ValidatedProfileEntry {
  return {
    profile: structuredClone(entry.profile),
    recipe: structuredClone(entry.recipe),
  };
}

export function scanExternalProfilesDir(
  profilesDir: string,
  engineId: string,
  lastGoodProfiles: Map<string, ValidatedProfileEntry>,
): DiskLoadResult<ValidatedProfileEntry> {
  if (!fs.existsSync(profilesDir)) {
    lastGoodProfiles.clear();
    return { items: [], diagnostics: [] };
  }

  let entries: string[];
  try {
    entries = fs
      .readdirSync(profilesDir)
      .filter((name) => name.endsWith('.json') && !name.endsWith('.tmp'))
      .sort();
  } catch (err) {
    return {
      items: [...lastGoodProfiles.values()].map(cloneEntry),
      diagnostics: [
        makeDiag({
          source: 'profile',
          fileName: 'profiles',
          code: 'read_error',
          message: `无法读取模型画像目录（${safeFsCode(err)}）`,
          preservedLastGood: lastGoodProfiles.size > 0,
        }),
      ],
    };
  }

  const presentStems = new Set<string>();
  const loaded: ValidatedProfileEntry[] = [];
  const diagnostics: ProfileLoadDiagnostic[] = [];

  for (const fileName of entries) {
    const stem = fileName.slice(0, -'.json'.length);
    if (!isSafeProfileId(stem)) {
      diagnostics.push(makeDiag({
        source: 'profile',
        fileName,
        profileId: stem,
        code: 'invalid_profile_id',
        message: `外部画像文件名 "${fileName}" 不符合安全 ID 规范`,
        preservedLastGood: false,
      }));
      continue;
    }
    if (isBuiltinProfileId(stem)) {
      diagnostics.push(makeDiag({
        source: 'profile',
        fileName,
        profileId: stem,
        code: 'builtin_id_collision',
        message: `外部画像 "${fileName}" 与官方内置画像 ID 冲突`,
        preservedLastGood: false,
      }));
      continue;
    }
    presentStems.add(stem);

    const fallbackPrev = (code: ProfileDiagnosticCode, message: string): void => {
      const prev = lastGoodProfiles.get(stem);
      diagnostics.push(makeDiag({
        source: 'profile',
        fileName,
        profileId: stem,
        code,
        message,
        preservedLastGood: Boolean(prev),
      }));
      if (prev) loaded.push(cloneEntry(prev));
    };

    const fullPath = path.join(profilesDir, fileName);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(fullPath);
    } catch (err) {
      fallbackPrev('read_error', `无法读取外部画像 "${fileName}"（${safeFsCode(err)}）`);
      continue;
    }
    if (stat.isSymbolicLink()) {
      fallbackPrev('symlink_rejected', `拒绝加载符号链接外部画像 "${fileName}"`);
      continue;
    }
    if (!stat.isFile()) {
      fallbackPrev('read_error', `外部画像项 "${fileName}" 不是常规文件`);
      continue;
    }

    const readResult = readUtf8FileStrict(fullPath);
    if (!readResult.ok) {
      if (readResult.kind === 'enoent') {
        presentStems.delete(stem);
        continue;
      }
      if (readResult.kind === 'invalid_utf8') {
        fallbackPrev(
          'invalid_utf8',
          `外部画像 "${fileName}" 包含非法 UTF-8 字节序列：${safeDiskMessage(readResult.error)}`,
        );
        continue;
      }
      fallbackPrev('read_error', `读取外部画像 "${fileName}" 失败（${safeFsCode(readResult.error)}）`);
      continue;
    }
    const rawText = readResult.text;

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText) as unknown;
    } catch (err) {
      fallbackPrev('invalid_json', `外部画像 "${fileName}" JSON 损坏：${safeDiskMessage(err)}`);
      continue;
    }

    const result = ModelProfileSchema.safeParse(parsedJson);
    if (!result.success) {
      fallbackPrev('invalid_schema', `外部画像 "${fileName}" Schema 校验失败：${formatZodSummary(result.error.issues)}`);
      continue;
    }
    if (result.data.id !== stem) {
      fallbackPrev('id_mismatch', `外部画像 "${fileName}" 的 id "${result.data.id}" 与文件名 "${stem}" 不一致`);
      continue;
    }
    if (isBuiltinProfileId(result.data.id)) {
      fallbackPrev('builtin_id_collision', `外部画像 "${fileName}" 与官方内置画像 ID "${result.data.id}" 冲突`);
      continue;
    }

    const candidate: ModelProfile = { ...result.data, isBuiltin: false };
    try {
      getDefaultProfileQuantize(candidate);
    } catch (err) {
      fallbackPrev('invalid_quantize_mode', `外部画像 "${fileName}" 默认量化配置无效：${safeDiskMessage(err)}`);
      continue;
    }

    let validated: ValidatedProfileEntry;
    try {
      validated = prepareValidatedProfile(candidate, engineId);
    } catch (err) {
      fallbackPrev('recipe_conversion_failed', `外部画像 "${fileName}" 配方转换失败：${safeDiskMessage(err)}`);
      continue;
    }

    lastGoodProfiles.set(stem, validated);
    loaded.push(cloneEntry(validated));
  }

  for (const cachedId of [...lastGoodProfiles.keys()]) {
    if (!presentStems.has(cachedId)) {
      lastGoodProfiles.delete(cachedId);
    }
  }

  return { items: loaded, diagnostics };
}
