import { types } from 'node:util';
import {
  SettingsMigrationConflictError, SettingsMigrationError, classifySafeErrorCategory,
} from './settingsMigration.js';

export type PluginLifecycleStage = 'reload' | 'load' | 'migrate' | 'activate';

export interface ResolvePluginLifecycleErrorParams {
  pluginId: string; stage: PluginLifecycleStage; err: unknown; hasSensitiveConfig: boolean;
}

export class PluginLifecycleKernelError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'PluginLifecycleKernelError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const MAX_LIFECYCLE_ERROR_LEN = 240;
const MAX_SCAN_LEN = 4096;
const REDACTED = '[REDACTED]';
const SENSITIVE_KEY_WORD_RE =
  /(?:^|[_-])(?:keys?|sig|sid|sas|tokens?|secrets?|passwords?|passwd|pwd|api[_-]?keys?|apikeys?|private[_-]?keys?|access[_-]?keys?|secret[_-]?keys?|oauth|auth(?:orization)?|cookies?|credentials?|signatures?|session(?:[_-]?id|id)?s?|bearer|jwt)(?:$|[_-]|[0-9])/i;
const RAW_URL_STOP_RE = /[\s/?#"'<>()（）[\]{}，。；、：]/;
const ENC_URL_RAW_STOP_RE = /[\s/?#&"'<>()（）[\]{}，。；、：]/;
const ENC1_URL_STOP_RE = /%(?:2[fF]|3[fF]|23|26|20|0[aAdD9]|22|27|3[cCeE]|28|29|5[bBdD]|7[bBdD])/y;
const ENC2_URL_STOP_RE =
  /%25(?:2[fF]|3[fF]|23|26|20|0[aAdD9]|22|27|3[cCeE]|28|29|5[bBdD]|7[bBdD])|%(?:26|23|20|0[aAdD9]|22|27|3[cCeE])/y;
const URL_LEVELS = [
  { schemeRe: /[a-zA-Z0-9]:\/\//g, rawStopRe: RAW_URL_STOP_RE, encStopRe: null, encAtRe: /%(?:25)?40/y, defaultAt: '@' },
  { schemeRe: /[a-zA-Z0-9]%3[aA]%2[fF]%2[fF]/g, rawStopRe: ENC_URL_RAW_STOP_RE, encStopRe: ENC1_URL_STOP_RE, encAtRe: /%40/y, defaultAt: '%40' },
  { schemeRe: /[a-zA-Z0-9]%253[aA]%252[fF]%252[fF]/g, rawStopRe: ENC_URL_RAW_STOP_RE, encStopRe: ENC2_URL_STOP_RE, encAtRe: /%2540|%40/y, defaultAt: '%2540' },
] as const;
const RAW_PCT_COLON_RE = /%(?:25)?3[aA]/i;
const PORT_TAIL_RE = /^\d{1,5}[,;.!?:]?$/;
const QUOTED_KEY_RE = /(\\?)(["'])([A-Za-z0-9_.%-]+)\1\2(?:\s*[:=]\s*)/g;
const HEADER_KV_KEY_RE = /(?<![A-Za-z0-9_%-])([A-Za-z0-9_%-]+)(?:[^\S\r\n]*:[^\S\r\n]*)/g;
const BEARER_PREFIX_RE = /(?<![A-Za-z0-9_-])(?:Bearer|Basic)[^\S\r\n]+/gi;
const BEARER_HINT_RE = /bearer|basic/i;
const PARAM_KEY_RE = /(?<![A-Za-z0-9_%-])([A-Za-z0-9_%-]+)(?:[^\S\r\n]*=[^\S\r\n]*)/g;
const ENC1_PARAM_KEY_RE =
  /(?:%3[fF]|%26|%23|(?<![A-Za-z0-9_%-]))((?:[A-Za-z0-9_-]|(?!%3[aAdDfF]|%26|%23|%2[fF]|%20)%[0-9a-fA-F]{2}){1,64})%3[dD]/g;
const ENC2_PARAM_KEY_RE =
  /(?:%253[fF]|%2526|%2523|(?<![A-Za-z0-9_%-]))((?:[A-Za-z0-9_-]|(?!%253[aAdDfF]|%2526|%2523|%252[fF]|%2520)%(?:25)?[0-9a-fA-F]{2}){1,64})%253[dD]/g;
const ENC1_PARAM_STOP_RE = /%(?:26|23|20|0[aAdD9]|22|27|3[cCeE])/y;
const ENC2_PARAM_STOP_RE = /%25(?:26|23|20|0[aAdD9]|22|27|3[cCeE])|%(?:26|23|20|0[aAdD9]|22|27|3[cCeE])/y;
const ALREADY_REDACTED_RE = /^["']?\[REDACTED\]["']?$/;
const SCALAR_STOP_RE = /[,};\]\r\n]/;
const BEARER_STOP_RE = /[\s"',;)\]}（）()，。；、]/;
const PARAM_STOP_RE = /[\s&#,;'"<>()（）\]}，。；、]/;
const TOKEN_PREFIX_RE =
  /(?<![A-Za-z0-9_])(?:hf_[A-Za-z0-9_-]{4,}|ghp_[A-Za-z0-9_-]{4,}|gho_[A-Za-z0-9_-]{4,}|github_pat_[A-Za-z0-9_-]{4,}|sk-[A-Za-z0-9_-]{6,}|AIza[0-9A-Za-z_-]{10,}|ya29\.[0-9A-Za-z._-]{4,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g;

function isInstanceOf<T>(err: unknown, Ctor: abstract new (...args: never[]) => T): err is T {
  try { return err instanceof Ctor; } catch { return false; }
}

function decodePercentSafe(input: string): string {
  let out = input;
  for (let i = 0; i < 2 && out.includes('%'); i += 1) {
    const next = out.replace(/%([0-9a-fA-F]{2})/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : '_';
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

function isSensitiveLifecycleKey(raw: string): boolean {
  if (raw.length < 3) return false;
  let k = raw.includes('%') ? decodePercentSafe(raw) : raw;
  if (/[A-Z]/.test(k)) {
    k = k.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/(?<=[A-Z])(?=[A-Z][a-z])/g, '_');
  }
  if (/[^A-Za-z0-9_-]/.test(k)) k = k.replace(/[^A-Za-z0-9_-]+/g, '_');
  return SENSITIVE_KEY_WORD_RE.test(k);
}

function scanReplace(input: string, re: RegExp, fn: (m: RegExpExecArray, s: string) => [string, number] | null): string {
  let out = '';
  let cursor = 0;
  re.lastIndex = 0;
  for (let m = re.exec(input); m !== null; m = re.exec(input)) {
    const hit = fn(m, input);
    if (!hit) continue;
    out += input.slice(cursor, m.index + m[0].length) + hit[0];
    cursor = hit[1];
    re.lastIndex = hit[1];
  }
  return cursor === 0 ? input : out + input.slice(cursor);
}

function skipQuotedValue(input: string, start: number, quote: string, escaped: boolean): number {
  for (let i = start; i < input.length;) {
    if (input[i] !== '\\') { if (!escaped && input[i] === quote) return i + 1; i += 1; continue; }
    if (!escaped) { i += 2; continue; }
    let n = 1;
    while (input[i + n] === '\\') n += 1;
    if (input[i + n] === quote && n % 4 === 1) return i + n + 1;
    i += n + (input[i + n] === quote ? 1 : 0);
  }
  return input.length;
}

function redactQuotedAt(s: string, start: number, guardClosing = false): [string, number] | null {
  const first = s[start];
  const isEsc = first === '\\' && (s[start + 1] === '"' || s[start + 1] === "'");
  if (first !== '"' && first !== "'" && !isEsc) return null;
  if (!isEsc && guardClosing && (s[start + 1] === undefined || /[,}\])]/.test(s[start + 1]!))) return null;
  const q = isEsc ? s[start + 1]! : first;
  const esc = isEsc ? '\\' : '';
  return [`${esc}${q}${REDACTED}${esc}${q}`, skipQuotedValue(s, start + esc.length + 1, q, isEsc)];
}

function isTruncatedAuth(auth: string, level: 0 | 1 | 2): boolean {
  if (auth.charCodeAt(0) === 91 && auth.startsWith(REDACTED) && auth !== REDACTED) return true;
  if (level === 0 && auth.includes('%') && RAW_PCT_COLON_RE.test(auth)) return true;
  if (level === 1 && auth.includes('%') && /%253[aA]/i.test(auth)) return true;
  const m = (level === 0 ? /:/ : level === 1 ? /(?:%3[aA]|:)/ : /(?:%253[aA]|%3[aA]|:)/).exec(auth);
  if (!m) return false;
  const right = auth.slice(m.index + m[0].length);
  return right.length > 0 && !PORT_TAIL_RE.test(right);
}

function redactUrlLevel(input: string, level: 0 | 1 | 2): string {
  const cfg = URL_LEVELS[level];
  return scanReplace(input, cfg.schemeRe, (m, s) => {
    const start = m.index + m[0].length;
    let end = start, litAt = -1, pctAt = -1, pctAtLen = 0;
    while (end < s.length) {
      const ch = s[end]!;
      if (ch === '[' && s.startsWith(REDACTED, end)) { end += REDACTED.length; continue; }
      if (cfg.rawStopRe.test(ch)) break;
      if (ch === '%') {
        if (cfg.encStopRe) { cfg.encStopRe.lastIndex = end; if (cfg.encStopRe.test(s)) break; }
        cfg.encAtRe.lastIndex = end;
        const atM = cfg.encAtRe.exec(s);
        if (atM) { pctAt = end; pctAtLen = atM[0].length; end += pctAtLen; continue; }
      } else if (ch === '@') { litAt = end; end += 1; continue; }
      end += 1;
    }
    if (end === start) return null;
    const useLit = level === 0 ? litAt > start : litAt > pctAt;
    const atPos = useLit ? litAt : pctAt;
    const atLen = useLit ? 1 : pctAtLen;
    if (atPos > start) {
      if (isTruncatedAuth(s.slice(atPos + atLen, end), level)) return [`${REDACTED}${cfg.defaultAt}`, end];
      if (atPos === start + REDACTED.length && s.startsWith(REDACTED, start)) return null;
      return [`${REDACTED}${level === 0 ? '@' : s.slice(atPos, atPos + atLen)}`, atPos + atLen];
    }
    return isTruncatedAuth(s.slice(start, end), level) ? [`${REDACTED}${cfg.defaultAt}`, end] : null;
  });
}

function scanTokenValue(s: string, start: number, stopRe: RegExp, encStopRe?: RegExp): [string, number] | null {
  const atStop = (pos: number): boolean => {
    if (pos >= s.length || stopRe.test(s[pos]!)) return true;
    if (!encStopRe || s[pos] !== '%') return false;
    encStopRe.lastIndex = pos;
    return encStopRe.test(s);
  };
  let end = start;
  while (s[end] === '[' && s.startsWith(REDACTED, end)) end += REDACTED.length;
  if (end === start + REDACTED.length && atStop(end)) return null;
  while (!atStop(end)) {
    if (s[end] === '[' && s.startsWith(REDACTED, end)) { end += REDACTED.length; continue; }
    end += 1;
  }
  return end === start ? null : [REDACTED, end];
}

function extractNormalizedWindow(raw: string): string {
  const parts: string[] = [];
  let total = 0, nextNl = raw.indexOf('\n', 0), nextCr = raw.indexOf('\r', 0);
  for (let pos = 0; pos < raw.length && total < MAX_SCAN_LEN;) {
    if (nextNl !== -1 && nextNl < pos) nextNl = raw.indexOf('\n', pos);
    if (nextCr !== -1 && nextCr < pos) nextCr = raw.indexOf('\r', pos);
    let lineStart = pos, lineEnd: number;
    if (nextCr !== -1 && (nextNl === -1 || nextCr < nextNl)) {
      lineEnd = nextCr;
      pos = nextCr + 1 < raw.length && raw.charCodeAt(nextCr + 1) === 10 ? nextCr + 2 : nextCr + 1;
    } else if (nextNl !== -1) {
      lineEnd = nextNl; pos = nextNl + 1;
    } else {
      lineEnd = raw.length; pos = raw.length;
    }
    while (lineStart < lineEnd && raw.charCodeAt(lineStart) <= 32) lineStart += 1;
    if (lineStart >= lineEnd) continue;
    if (raw.startsWith('at', lineStart) && lineStart + 2 < lineEnd && /\s/.test(raw[lineStart + 2]!)) continue;
    const budget = MAX_SCAN_LEN - total;
    const rawLen = lineEnd - lineStart;
    let slice = raw.slice(lineStart, rawLen <= budget ? lineEnd : lineStart + budget);
    if (rawLen > budget && (slice.includes('://') || (slice.includes('%') && /%(?:25)?3a%(?:25)?2f%(?:25)?2f/i.test(slice)))) {
      for (let scan = lineStart + budget; scan < lineEnd && !RAW_URL_STOP_RE.test(raw[scan]!); scan += 1) {
        if (raw[scan] === '@' || (raw[scan] === '%' && /^%(?:25)?40/i.test(raw.slice(scan, scan + 5)))) { slice += '@'; break; }
      }
    }
    const clean = slice.replace(/(?:[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]|[^\S\r\n])+/g, ' ').trim();
    if (!clean) continue;
    parts.push(clean);
    total += clean.length + 1;
  }
  return parts.join('\n');
}

function extractStandardErrorMessage(err: unknown): string | null {
  try {
    if (!types.isNativeError(err) || !(err instanceof Error)) return null;
    if (Object.getPrototypeOf(err) !== Error.prototype || err.name !== 'Error') return null;
    return typeof err.message === 'string' ? err.message : null;
  } catch { return null; }
}

export function formatSafeLifecycleError(pluginId: string, stage: PluginLifecycleStage, err: unknown): string {
  const category = classifySafeErrorCategory(err);
  switch (stage) {
    case 'reload': return `插件 ${pluginId} 热重载失败（清单校验阶段，异常类别：${category}）`;
    case 'load': return `插件 ${pluginId} 加载失败（模块加载阶段，异常类别：${category}）`;
    case 'migrate': return `插件 ${pluginId} 配置迁移失败（迁移阶段，异常类别：${category}）`;
    case 'activate': return `插件 ${pluginId} 激活失败（激活阶段，异常类别：${category}）`;
  }
}

export function redactSensitiveText(raw: string): string {
  let redacted = raw;
  if (!redacted) return '';
  if (redacted.includes('://')) redacted = redactUrlLevel(redacted, 0);
  if (redacted.includes('%')) redacted = redactUrlLevel(redactUrlLevel(redacted, 1), 2);
  if (redacted.includes('"') || redacted.includes("'")) {
    redacted = scanReplace(redacted, QUOTED_KEY_RE, (m, s) => {
      if (!isSensitiveLifecycleKey(m[3]!)) return null;
      const start = m.index + m[0].length;
      const quoted = redactQuotedAt(s, start);
      if (quoted) return quoted;
      if (!s[start] || s[start] === '{' || (s[start] === '[' && !s.startsWith(REDACTED, start))) return null;
      let end = start;
      while (s[end] === '[' && s.startsWith(REDACTED, end)) end += REDACTED.length;
      const afterRedacted = end;
      while (end < s.length && !SCALAR_STOP_RE.test(s[end]!)) {
        if (s[end] === '[' && s.startsWith(REDACTED, end)) { end += REDACTED.length; continue; }
        end += 1;
      }
      if (afterRedacted === start + REDACTED.length && s.slice(afterRedacted, end).trim() === '') return null;
      return end === start ? null : [REDACTED, end];
    });
  }
  if (redacted.includes(':')) {
    redacted = scanReplace(redacted, HEADER_KV_KEY_RE, (m, s) => {
      if (!isSensitiveLifecycleKey(m[1]!)) return null;
      const start = m.index + m[0].length;
      const nl = s.indexOf('\n', start);
      const end = nl === -1 ? s.length : nl;
      const trimmed = s.slice(start, end).trim();
      return !trimmed || ALREADY_REDACTED_RE.test(trimmed) ? null : [REDACTED, end];
    });
  }
  if (BEARER_HINT_RE.test(redacted)) {
    redacted = scanReplace(redacted, BEARER_PREFIX_RE, (m, s) => scanTokenValue(s, m.index + m[0].length, BEARER_STOP_RE));
  }
  if (redacted.includes('=')) {
    redacted = scanReplace(redacted, PARAM_KEY_RE, (m, s) => {
      if (!isSensitiveLifecycleKey(m[1]!)) return null;
      const start = m.index + m[0].length;
      return redactQuotedAt(s, start, true) ?? scanTokenValue(s, start, PARAM_STOP_RE);
    });
  }
  if (redacted.includes('%')) {
    redacted = scanReplace(redacted, ENC1_PARAM_KEY_RE, (m, s) =>
      isSensitiveLifecycleKey(m[1]!) ? scanTokenValue(s, m.index + m[0].length, PARAM_STOP_RE, ENC1_PARAM_STOP_RE) : null);
    redacted = scanReplace(redacted, ENC2_PARAM_KEY_RE, (m, s) =>
      isSensitiveLifecycleKey(m[1]!) ? scanTokenValue(s, m.index + m[0].length, PARAM_STOP_RE, ENC2_PARAM_STOP_RE) : null);
  }
  return redacted.replace(TOKEN_PREFIX_RE, REDACTED);
}

export function sanitizeLifecycleMessage(raw: string): string {
  const collapsed = redactSensitiveText(extractNormalizedWindow(raw)).replace(/[\u0000-\u001F\u007F\s]+/g, ' ').trim();
  return collapsed.length <= MAX_LIFECYCLE_ERROR_LEN ? collapsed : `${collapsed.slice(0, MAX_LIFECYCLE_ERROR_LEN - 3)}...`;
}

export function resolvePluginLifecycleError(params: ResolvePluginLifecycleErrorParams): string {
  const { pluginId, stage, err, hasSensitiveConfig } = params;
  if (isInstanceOf(err, PluginLifecycleKernelError)) return err.message;
  if (stage === 'migrate') {
    return isInstanceOf(err, SettingsMigrationConflictError) || isInstanceOf(err, SettingsMigrationError)
      ? err.message : formatSafeLifecycleError(pluginId, 'migrate', err);
  }
  if (stage === 'reload' || hasSensitiveConfig) return formatSafeLifecycleError(pluginId, stage, err);
  const rawMessage = extractStandardErrorMessage(err);
  return rawMessage === null ? formatSafeLifecycleError(pluginId, stage, err) : sanitizeLifecycleMessage(rawMessage) || formatSafeLifecycleError(pluginId, stage, err);
}
