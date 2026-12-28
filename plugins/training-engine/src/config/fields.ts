import { z } from 'zod';
import { isIP } from 'node:net';

export const formatSchema = z.enum(['json', 'yaml', 'toml']);
export type ConfigFormat = z.infer<typeof formatSchema>;
export const count = z.number().int().safe().nonnegative();
export const positive = z.number().finite().positive();
export const nonnegative = z.number().finite().nonnegative();
export const probability = z.number().finite().min(0).max(1);
export const seed = count.max(2147483647).nullable();
export const required = z.string().trim().min(1, '此项不能为空');
export const plainText = z.string().regex(/^[^\0\r\n]*$/u, '不能包含换行或空字符');
export const identifier = required.regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u, '标识格式无效');
const device = /^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])(?:\.|$)/i;
export const filename = required.max(80).regex(/^(?!\.)(?!.*\.$)[\p{L}\p{N}_.-]+$/u, '名称不能包含路径符号')
  .refine((v) => !device.test(v), '名称与系统保留名冲突');

const unsafeKey = new Set(['__proto__', 'prototype', 'constructor', '<<']);
const secret = /(?:^|[_-])(?:api[_-]?key|access[_-]?key|private[_-]?key|password|passwd|passphrase|token|secret|cookie|credentials?|authorization|bearer)$/i;
const credential = /(?:\b(?:hf_|ghp_|sk-)[a-zA-Z0-9_-]{12,}|\bBearer\s+[a-zA-Z0-9._~+/=-]{8,}|-----BEGIN [\w ]*PRIVATE KEY-----|https?:\/\/[^\s/]*@)/i;
const secretAssignment = /(?:^|[\s"'?&;])(?:[a-z0-9_-]*[_-])?(?:api[_-]?key|hf[_-]?token|token|access[_-]?token|password|secret|cookie|authorization)["']?\s*[:=]\s*["']?(?!\$|__REDACTED__)[a-zA-Z0-9._/+=-]+/i;

export function sensitiveKey(key: string): boolean {
  return secret.test(key.replace(/([a-z0-9])([A-Z])/g, '$1_$2'));
}

function reference(value: unknown): boolean {
  return value === null || value === '' || typeof value === 'string' &&
    /^(?:\$[A-Z_][A-Z0-9_]*|\$\{[A-Z_][A-Z0-9_]*\}|__REDACTED__)$/u.test(value);
}

/** Validate before Zod can strip unknown keys or coerce object prototypes. */
export const configTree = z.unknown().superRefine((root, ctx) => {
  let nodes = 0;
  let bad = false;
  const stop = (path: (string | number)[], message: string) => {
    ctx.addIssue({ code: 'custom', path, message, fatal: true });
    bad = true;
  };
  const visit = (value: unknown, path: (string | number)[]): void => {
    if (bad) return;
    if (path.length > 32 || ++nodes > 50_000) return stop(path, '配置嵌套过深或项目过多');
    if (value === null || typeof value === 'boolean') return;
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) stop(path, '数值超出支持范围');
      return;
    }
    if (typeof value === 'string') {
      if (value.includes('\0')) stop(path, '配置含空字符');
      else if (credential.test(value) || secretAssignment.test(value)) stop(path, '配置含明文凭据');
      return;
    }
    if (typeof value !== 'object') return stop(path, '配置只能包含可序列化的数据');
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length && !bad; i++) visit(value[i], [...path, i]);
      return;
    }
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      return stop(path, '不支持的对象类型');
    }
    for (const [key, item] of Object.entries(value)) {
      if (unsafeKey.has(key) || /[\0\r\n]/.test(key)) return stop(path, '配置含无效字段名');
      if (sensitiveKey(key) && !reference(item)) return stop([...path, key], '禁止在配置中保存明文凭据');
      visit(item, [...path, key]);
      if (bad) return;
    }
  };
  visit(root, []);
});

export function safePath(text: string): boolean {
  if (/[\u0000-\u001f\u007f<>|*?"\x60;]/u.test(text) || /\$\(/.test(text)) return false;
  let v = text;
  for (let i = 0; i < 4; i++) {
    if (v.split(/[/\\]/u).some((part) => /^\.\.\s*$/u.test(part))) return false;
    if (!/%[0-9a-f]{2}/i.test(v)) return true;
    try { v = decodeURIComponent(v); } catch { return false; }
    if (/[\0\r\n]/u.test(v)) return false;
  }
  return false;
}

function publicHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (!host || /(^|\.)(?:localhost|local|internal)$/u.test(host)) return false;
  const family = isIP(host);
  if (family === 6) return /^[23][0-9a-f]{3}:/i.test(host) && !/^2001:db8:/i.test(host);
  if (family === 4) {
    const [a, b] = host.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a! >= 224 || (a === 169 && b === 254)
      || (a === 100 && b! >= 64 && b! <= 127) || (a === 172 && b! >= 16 && b! <= 31)
      || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)));
  }
  return host.includes('.') && host.split('.').every((s) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(s));
}

/** Static URL checks only. The transfer layer must independently check DNS and every redirect. */
export function safeSource(text: string): boolean {
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text) || /^[A-Z]:[/\\]/i.test(text)) return safePath(text);
  try {
    const url = new URL(text);
    return /^https:\/\//i.test(text) && url.protocol === 'https:' && !url.username && !url.password &&
      !text.includes('\\') && !/[\0\r\n]/.test(text) && publicHost(url.hostname) &&
      safePath(text.split(/[?#]/u, 1)[0]!) && ![...url.searchParams.keys()].some(sensitiveKey);
  } catch { return false; }
}

export const localPath = required.refine((v) => !v.includes('://') && safePath(v), '路径无效或包含上级目录');
export const pathOrEmpty = z.union([z.literal(''), localPath]);
export const modelSource = required.refine(safeSource, '模型路径或 URL 无效');
export const launch = plainText.trim().min(1).refine((s) => !/[;\x60|]|&&|\$\(/.test(s), '启动命令包含非法控制符');
export const pattern = required.max(256).refine((value) => {
  try { new RegExp(value); return true; } catch { return false; }
}, '正则表达式语法错误');
