import type { PluginManifest } from '@stelaxis/plugin-sdk';

const releasePattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const numeric = /^\d+$/;

function parseRelease(version: string): { core: bigint[]; pre: string[] } {
  const parsed = releasePattern.exec(version);
  const pre = parsed?.[4]?.split('.') ?? [];
  if (!parsed || pre.some((v) => numeric.test(v) && v.length > 1 && v.startsWith('0'))) {
    throw new Error('外部插件版本必须采用有效的语义化版本号');
  }
  return { core: parsed.slice(1, 4).map(BigInt), pre };
}

export function assertExternalRelease(version: string): void {
  parseRelease(version);
}

function compareRelease(first: string, second: string): number {
  const a = parseRelease(first);
  const b = parseRelease(second);
  for (let i = 0; i < a.core.length; i++) {
    if (a.core[i]! < b.core[i]!) return -1;
    if (a.core[i]! > b.core[i]!) return 1;
  }
  if (!a.pre.length || !b.pre.length) return Number(!a.pre.length) - Number(!b.pre.length);
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const left = a.pre[i]!;
    const right = b.pre[i]!;
    if (left === right) continue;
    const leftNumeric = numeric.test(left);
    const rightNumeric = numeric.test(right);
    if (leftNumeric && rightNumeric) return BigInt(left) < BigInt(right) ? -1 : 1;
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

export class PluginUpgradeConflictError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'PluginUpgradeConflictError';
  }
}

export type PluginUpgradeStage = 'swap' | 'load' | 'migrate' | 'activate' | 'commit';

export class PluginUpgradeRollbackError extends Error {
  readonly code: 'PLUGIN_UPGRADE_ROLLED_BACK' | 'PLUGIN_UPGRADE_ROLLBACK_FAILED';
  readonly restoredVersion: string | null;
  constructor(readonly stage: PluginUpgradeStage, readonly rolledBack: boolean, previousVersion: string) {
    super(rolledBack ? `升级失败，已恢复旧版 v${previousVersion}` : '升级未完成。已保留恢复记录，请重启应用后检查插件');
    this.name = 'PluginUpgradeRollbackError';
    this.code = rolledBack ? 'PLUGIN_UPGRADE_ROLLED_BACK' : 'PLUGIN_UPGRADE_ROLLBACK_FAILED';
    this.restoredVersion = rolledBack ? previousVersion : null;
  }
}

export function assertUpgradeAllowed(previous: PluginManifest, next: PluginManifest, storedSchema: number): void {
  if (next.id !== previous.id) throw new PluginUpgradeConflictError('PLUGIN_UPGRADE_ID_MISMATCH', '升级压缩包与目标插件标识不一致');
  const comparison = compareRelease(next.version, previous.version);
  if (comparison <= 0) {
    throw new PluginUpgradeConflictError('PLUGIN_UPGRADE_VERSION_NOT_NEWER', '上传的版本必须高于当前版本');
  }
  if (Number(next.apiVersion) < Number(previous.apiVersion) || next.category !== previous.category) {
    throw new PluginUpgradeConflictError('PLUGIN_UPGRADE_CONTRACT_CHANGED', '升级不能降低 SDK 版本或变更插件类别');
  }
  const oldSchema = Math.max(previous.settingsSchemaVersion ?? 0, storedSchema);
  if ((next.settingsSchemaVersion ?? 0) < oldSchema) {
    throw new PluginUpgradeConflictError('PLUGIN_UPGRADE_SCHEMA_DOWNGRADE', '升级不能降低或移除既有配置版本');
  }
  const allowed = new Set(previous.permissions);
  if (next.permissions.some((permission) => !allowed.has(permission))) {
    throw new PluginUpgradeConflictError('PLUGIN_UPGRADE_PERMISSION_EXPANDED', '升级包要求新增权限，已保留当前版本');
  }
}
