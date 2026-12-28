import type { PluginManifest, PluginServerModule } from '@stelaxis/plugin-sdk';
import type { StelaxisDatabase } from '../db/database.js';
import {
  SETTINGS_SCHEMA_VERSION_KEY,
  type CommitMigratedSettingsParams,
  type CommitMigratedSettingsResult,
  type ScopeSettingsBaseline,
  type SettingsMigrationConflictReason,
} from '../db/settingsStore.js';
import type { EventBus } from '../events/eventBus.js';

export const DEFAULT_SETTINGS_MIGRATION_TIMEOUT_MS = 15_000;

const SAFE_ERROR_CATEGORIES: ReadonlySet<string> = new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError',
  'URIError', 'EvalError', 'AggregateError', 'AbortError', 'TimeoutError',
]);

export type SettingsMigrationErrorCode =
  | 'INVALID_SCHEMA_VERSION' | 'INVALID_MIGRATION_HOOK' | 'MIGRATION_TIMEOUT'
  | 'MIGRATION_HOOK_FAILED' | 'INVALID_MIGRATION_RETURN' | 'EMPTY_MIGRATION_RESULT'
  | 'MIGRATION_COMMIT_FAILED';

export type SettingsMigrationStage = 'validate' | 'hook' | 'commit';

export interface SettingsMigrationErrorOptions {
  code: SettingsMigrationErrorCode;
  pluginId: string;
  stage: SettingsMigrationStage;
  category: string;
  message: string;
}

export interface SettingsMigrationResult {
  migrated: boolean;
  previousVersion: number;
  currentVersion: number;
}

export interface RunSettingsMigrationParams {
  manifest: PluginManifest;
  pluginMod: PluginServerModule | null;
  storage: StelaxisDatabase;
  events: Pick<EventBus, 'emit'>;
  timeoutMs?: number;
}

export function classifySafeErrorCategory(err: unknown): string {
  try {
    if (err instanceof Error) {
      const name = err.name;
      if (typeof name === 'string' && SAFE_ERROR_CATEGORIES.has(name)) return name;
    }
  } catch {
    // 忽略恶意 getter 或 Proxy 抛错，统一回退至 UnknownError
  }
  return 'UnknownError';
}

export class SettingsMigrationConflictError extends Error {
  readonly code = 'SETTINGS_MIGRATION_CONFLICT';
  readonly pluginId: string;
  readonly reason: SettingsMigrationConflictReason;

  constructor(pluginId: string, reason: SettingsMigrationConflictReason) {
    const detail =
      reason === 'version_changed'
        ? '配置 Schema 版本在迁移期间发生并发变更'
        : '配置内容在迁移期间发生并发修改';
    super(`插件 ${pluginId} 设置迁移发生并发冲突（${reason}）：${detail}，已取消本次提交以防覆盖最新配置`);
    this.name = 'SettingsMigrationConflictError';
    this.pluginId = pluginId;
    this.reason = reason;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class SettingsMigrationError extends Error {
  readonly code: SettingsMigrationErrorCode;
  readonly pluginId: string;
  readonly stage: SettingsMigrationStage;
  readonly category: string;

  constructor(opts: SettingsMigrationErrorOptions) {
    super(opts.message);
    this.name = 'SettingsMigrationError';
    this.code = opts.code;
    this.pluginId = opts.pluginId;
    this.stage = opts.stage;
    this.category = opts.category;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function makeMigrationError(
  code: SettingsMigrationErrorCode,
  pluginId: string,
  stage: SettingsMigrationStage,
  category: string,
  message: string,
): SettingsMigrationError {
  return new SettingsMigrationError({ code, pluginId, stage, category, message });
}

function makeHookFailedError(pluginId: string, err: unknown): SettingsMigrationError {
  const category = classifySafeErrorCategory(err);
  return makeMigrationError(
    'MIGRATION_HOOK_FAILED', pluginId, 'hook', category,
    `插件 ${pluginId} 配置迁移失败（迁移钩子阶段，异常类别：${category}）`,
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeParseSettingJson(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return raw; }
}

function buildValuesFromBaseline(baseline: ScopeSettingsBaseline): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const entry of baseline.entries) {
    if (entry.key === SETTINGS_SCHEMA_VERSION_KEY) continue;
    Object.defineProperty(values, entry.key, {
      value: safeParseSettingJson(entry.valueJson), enumerable: true, writable: true, configurable: true,
    });
  }
  return values;
}

function countEffectiveSettingKeys(record: Record<string, unknown>): number {
  let count = 0;
  for (const [key, value] of Object.entries(record)) {
    if (key !== SETTINGS_SCHEMA_VERSION_KEY && value !== undefined) count += 1;
  }
  return count;
}

function commitMigrationSafely(
  storage: StelaxisDatabase,
  pluginId: string,
  params: CommitMigratedSettingsParams,
): CommitMigratedSettingsResult {
  try {
    return storage.commitMigratedSettings(pluginId, params);
  } catch (err) {
    const category = classifySafeErrorCategory(err);
    throw makeMigrationError(
      'MIGRATION_COMMIT_FAILED', pluginId, 'commit', category,
      `插件 ${pluginId} 配置迁移提交失败（配置提交阶段，异常类别：${category}）`,
    );
  }
}

export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  messageOrFactory: string | (() => Error),
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(typeof messageOrFactory === 'function' ? messageOrFactory() : new Error(messageOrFactory));
    }, ms);
    promise.then(
      (val) => { clearTimeout(timer); resolve(val); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

export function collectSecretFieldKeys(manifest: PluginManifest): Set<string> {
  return new Set(
    manifest.contributes.settings
      .filter((field) => field.key !== SETTINGS_SCHEMA_VERSION_KEY && (field.secret || field.type === 'password'))
      .map((field) => field.key),
  );
}

/**
 * 插件激活前按作用域执行设置 Schema 版本迁移并原子落盘：
 * - 未声明 `settingsSchemaVersion` 的 v1 老插件直接返回；`storedVersion >= targetVersion` 不迁移不降级；
 * - 含 `onMigrateSettings` 时不跨 await 持锁，提交时做 CAS 校验，并发冲突抛 `SettingsMigrationConflictError`；
 * - 任何不可信异常均封装为 `SettingsMigrationError`（仅含安全阶段与白名单类别，绝不外泄配置原文或堆栈）。
 */
export async function runSettingsMigrationBeforeActivate(
  params: RunSettingsMigrationParams,
): Promise<SettingsMigrationResult> {
  const { manifest, pluginMod, storage, events } = params;
  const storedVersion = storage.getScopeSchemaVersion(manifest.id);
  const targetVersion = manifest.settingsSchemaVersion;

  if (targetVersion === undefined) {
    return { migrated: false, previousVersion: storedVersion, currentVersion: storedVersion };
  }
  if (!Number.isSafeInteger(targetVersion) || targetVersion <= 0) {
    throw makeMigrationError(
      'INVALID_SCHEMA_VERSION', manifest.id, 'validate', 'RangeError',
      `插件 ${manifest.id} 声明了非法的 settingsSchemaVersion`,
    );
  }
  if (storedVersion >= targetVersion) {
    return { migrated: false, previousVersion: storedVersion, currentVersion: storedVersion };
  }

  let rawHook: unknown;
  try {
    rawHook = pluginMod?.onMigrateSettings;
  } catch (err) {
    throw makeHookFailedError(manifest.id, err);
  }
  if (rawHook !== undefined && typeof rawHook !== 'function') {
    throw makeMigrationError(
      'INVALID_MIGRATION_HOOK', manifest.id, 'validate', 'TypeError',
      `插件 ${manifest.id} 的 onMigrateSettings 必须为函数`,
    );
  }
  const migrateHook = rawHook as PluginServerModule['onMigrateSettings'];
  const secretKeys = collectSecretFieldKeys(manifest);

  if (migrateHook) {
    const baseline = storage.getScopeSettingsBaseline(manifest.id);
    if (baseline.version >= targetVersion) {
      return { migrated: false, previousVersion: baseline.version, currentVersion: baseline.version };
    }
    const currentValues = buildValuesFromBaseline(baseline);
    const hasExistingSettings = baseline.entries.some((entry) => entry.key !== SETTINGS_SCHEMA_VERSION_KEY);
    const timeoutMs =
      typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
        ? params.timeoutMs
        : DEFAULT_SETTINGS_MIGRATION_TIMEOUT_MS;

    let timeoutError: SettingsMigrationError | null = null;
    let migrated: unknown;
    try {
      migrated = await withTimeout(
        Promise.resolve().then(() =>
          migrateHook.call(pluginMod, baseline.version, targetVersion, currentValues, { pluginId: manifest.id, manifest }),
        ),
        timeoutMs,
        () => {
          timeoutError = makeMigrationError(
            'MIGRATION_TIMEOUT', manifest.id, 'hook', 'TimeoutError',
            `插件 ${manifest.id} 配置迁移超时（迁移钩子阶段，超过 ${timeoutMs}ms）`,
          );
          return timeoutError;
        },
      );
    } catch (err) {
      if (timeoutError !== null && err === timeoutError) throw timeoutError;
      throw makeHookFailedError(manifest.id, err);
    }

    let plain = false;
    let effectiveCount = 0;
    try {
      plain = isPlainRecord(migrated);
      if (plain) effectiveCount = countEffectiveSettingKeys(migrated as Record<string, unknown>);
    } catch (err) {
      throw makeHookFailedError(manifest.id, err);
    }
    if (!plain) {
      throw makeMigrationError(
        'INVALID_MIGRATION_RETURN', manifest.id, 'validate', 'TypeError',
        `插件 ${manifest.id} 的 onMigrateSettings 返回值必须为非空非数组普通对象`,
      );
    }
    if (hasExistingSettings && effectiveCount === 0) {
      throw makeMigrationError(
        'EMPTY_MIGRATION_RESULT', manifest.id, 'validate', 'RangeError',
        `插件 ${manifest.id} 的 onMigrateSettings 返回空配置对象，已拒绝清空存量配置`,
      );
    }

    const commitResult = commitMigrationSafely(storage, manifest.id, {
      targetVersion, nextValues: migrated as Record<string, unknown>, secretKeys, expectedBaseline: baseline,
    });
    if (commitResult.conflict) {
      throw new SettingsMigrationConflictError(manifest.id, commitResult.conflictReason ?? 'settings_changed');
    }
    if (commitResult.applied) events.emit({ type: 'settings.changed', scope: manifest.id });
    return { migrated: commitResult.applied, previousVersion: commitResult.previousVersion, currentVersion: commitResult.currentVersion };
  }

  const commitResult = commitMigrationSafely(storage, manifest.id, { targetVersion, secretKeys });
  if (commitResult.applied) events.emit({ type: 'settings.changed', scope: manifest.id });
  return { migrated: commitResult.applied, previousVersion: commitResult.previousVersion, currentVersion: commitResult.currentVersion };
}
