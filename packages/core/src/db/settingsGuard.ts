export const SETTINGS_SCHEMA_VERSION_KEY = '_schemaVersion';
export const REDACTED_SECRET_PLACEHOLDER = '__REDACTED__';

export function safeParseSettingJson(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return raw; }
}

export function parseSchemaVersionJson(raw: string): number {
  const parsed = safeParseSettingJson(raw);
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function assertValidScope(scope: string): void {
  if (!scope || typeof scope !== 'string') throw new Error('设置作用域不能为空');
}

export function assertWritableSettingKey(key: string): void {
  if (!key || typeof key !== 'string') throw new Error('设置项键名不能为空');
  if (key === SETTINGS_SCHEMA_VERSION_KEY) {
    throw new Error(`禁止直接修改内部保留设置键：${SETTINGS_SCHEMA_VERSION_KEY}`);
  }
}

export function serializeSettingValue(key: string, value: unknown): string {
  let serialized: string | undefined;
  let validationError: Error | null = null;
  try {
    serialized = JSON.stringify(value, (_prop, current: unknown) => {
      if (typeof current === 'function' || typeof current === 'symbol' || typeof current === 'bigint') {
        validationError = new Error(`设置项「${key}」包含不可序列化类型`);
        throw validationError;
      }
      if (typeof current === 'number' && !Number.isFinite(current)) {
        validationError = new Error(`设置项「${key}」包含非有限数值`);
        throw validationError;
      }
      return current;
    });
  } catch (err) {
    if (validationError && err === validationError) throw validationError;
    throw new Error(`设置项「${key}」无法序列化为有效 JSON`);
  }
  if (typeof serialized !== 'string') throw new Error(`设置项「${key}」无法序列化为有效 JSON`);
  return serialized;
}
