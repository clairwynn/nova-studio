import { configTree, type ConfigFormat } from './fields.js';
import { parseRawConfig, writeRawConfig } from './rawCodec.js';
import { parseTrainConfig, type ScriptConfig, type StelaxisTrainConfig } from './schema.js';

export { ConfigFormatError, MAX_CONFIG_BYTES, parseRawConfig } from './rawCodec.js';

export function serializeConfig(config: StelaxisTrainConfig, format: ConfigFormat): string {
  const parsed = parseTrainConfig(config);
  const { rawOverride, ...fields } = parsed;
  if (fields.mode === 'engine' && rawOverride.locked && format === rawOverride.format) {
    return rawOverride.content;
  }
  // Never recursively embed the preview editor state in an engine payload.
  return writeRawConfig(fields, format, true);
}

/** The script file is an arbitrary user document, distinct from the host-side job envelope. */
export function serializeScriptFile(config: ScriptConfig, format: ConfigFormat): string {
  const parsed = parseTrainConfig(config);
  if (parsed.mode !== 'script' || !parsed.scriptMode.configFile) throw new Error('未提供脚本配置文件');
  const file = parsed.scriptMode.configFile;
  if (file.format === format) return file.content;
  return writeRawConfig(parseRawConfig(file.content, file.format), format);
}

export function lockRawConfig(current: StelaxisTrainConfig, content: string, format: ConfigFormat): StelaxisTrainConfig {
  return parseTrainConfig({ ...current, rawOverride: { locked: true, format, content } });
}

export function unlockRawConfig(current: StelaxisTrainConfig): StelaxisTrainConfig {
  const effective = parseTrainConfig(current);
  return parseTrainConfig({ ...effective, rawOverride: { locked: false, format: effective.rawOverride.format, content: '' } });
}

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
function merge(target: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const updated = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    const previous = updated[key];
    updated[key] = isObject(previous) && isObject(value) ? merge(previous, value) : value;
  }
  return updated;
}

export function applyFormPatch(current: StelaxisTrainConfig, patch: Record<string, unknown>): StelaxisTrainConfig {
  if (current.rawOverride.locked) throw new Error('源码已锁定，表单不可写入');
  configTree.parse(patch);
  if (['mode', 'schemaVersion', 'rawOverride'].some((key) => Object.hasOwn(patch, key))) {
    throw new Error('不能通过表单补丁更改模式、版本或源码锁');
  }
  return parseTrainConfig(merge(current, patch));
}
