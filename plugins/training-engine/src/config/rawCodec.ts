import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { parseDocument, stringify as stringifyYaml } from 'yaml';
import { configTree, formatSchema, type ConfigFormat } from './fields.js';

export const MAX_CONFIG_BYTES = 1024 * 1024;

export class ConfigFormatError extends Error {
  constructor(readonly format: ConfigFormat, message: string) {
    super(message);
    this.name = 'ConfigFormatError';
  }
}

function checkSize(content: string, format: ConfigFormat): void {
  if (typeof content !== 'string' || !content.trim()) throw new ConfigFormatError(format, '配置不能为空');
  if (content.length > MAX_CONFIG_BYTES || new TextEncoder().encode(content).byteLength > MAX_CONFIG_BYTES) {
    throw new ConfigFormatError(format, '配置大小超过 1 MiB');
  }
}

function parseYaml(content: string, json: boolean): unknown {
  // YAML's AST also supplies duplicate-key checks after strict JSON syntax validation.
  const doc = parseDocument(content, {
    prettyErrors: false, schema: json ? 'json' : 'core', uniqueKeys: true, stringKeys: true,
    strict: true, merge: false,
  });
  if (doc.errors.length || doc.warnings.length) throw new Error('配置语法无效');
  return doc.toJS({ maxAliasCount: 0 });
}

/** Accept arbitrary script option objects as well as complete engine configs. */
export function parseRawConfig(content: string, format: ConfigFormat): Record<string, unknown> {
  formatSchema.parse(format);
  checkSize(content, format);
  const input = content.replace(/^\uFEFF/u, '');
  let parsed: unknown;
  try {
    if (format === 'toml') {
      parsed = parseToml(input, { maxDepth: 32, unsafeKeyBehaviour: 'throw', integersAsBigInt: 'asNeeded' });
    } else if (format === 'json') {
      parsed = JSON.parse(input);
      parseYaml(input, true);
    } else {
      parsed = parseYaml(input, false);
    }
  } catch {
    // Never include the parser's source excerpt in UI or logs.
    throw new ConfigFormatError(format, format.toUpperCase() + ' 语法无效、键名重复或结构不受支持');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigFormatError(format, '配置顶层必须是对象');
  }
  const result = configTree.safeParse(parsed);
  if (!result.success) throw new ConfigFormatError(format, result.error.issues[0]?.message ?? '配置内容无效');
  return parsed as Record<string, unknown>;
}

// TOML has no null. Only suppress values that the typed engine schema restores as null.
const NULL_DEFAULTS = new Set([
  'seed', 'optimizer.unetLr', 'optimizer.textEncoderLr', 'optimizer.textEncoder2Lr',
  'optimizer.loraPlusLrRatio', 'scheduler.warmupRatio', 'diffusion.minSnrGamma', 'diffusion.distilledGuidanceScale',
]);
function assertTomlValues(input: unknown, engine: boolean, path: string[] = []): void {
  if (input === null) {
    if (engine && path.every((key) => !key.includes('.')) && NULL_DEFAULTS.has(path.join('.'))) return;
    throw new ConfigFormatError('toml', '此配置包含 TOML 无法保留的空值');
  }
  if (typeof input === 'object') {
    for (const [key, child] of Object.entries(input)) assertTomlValues(child, engine, [...path, key]);
  }
}

export function writeRawConfig(input: Record<string, unknown>, format: ConfigFormat, engine = false): string {
  formatSchema.parse(format);
  configTree.parse(input);
  if (format === 'toml') assertTomlValues(input, engine);
  let text: string;
  try {
    text = format === 'toml' ? stringifyToml(input, { maxDepth: 32 })
      : format === 'yaml' ? stringifyYaml(input, { aliasDuplicateObjects: false, lineWidth: 0 })
      : JSON.stringify(input, null, 2) + '\n';
  } catch {
    throw new ConfigFormatError(format, '此配置无法写入所选格式');
  }
  checkSize(text, format);
  return text;
}
