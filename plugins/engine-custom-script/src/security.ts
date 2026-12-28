import type { TrainProgressEvent } from '@stelaxis/plugin-sdk';

export const MAX_CUSTOM_REGEX_LENGTH = 256;
export const MAX_REGEX_LINE_LENGTH = 512;
export const REDACTED_PLACEHOLDER = '[REDACTED]';

const MAX_REGEX_GROUP_DEPTH = 6;
const MAX_REGEX_REPEAT_BOUND = 64;
const MAX_REGEX_UNBOUNDED_TOTAL = 8;
const MAX_SANITIZE_DEPTH = 12;

const SENSITIVE_KEY_RE =
  /(?:hf_?token|api_?key|access_?key|secret_?key|private_?key|session_?key|authorization|proxy-authorization|password|passwd|passphrase|token|secret|cookie|set-cookie|credential|bearer)/i;

export const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

type AtomClass = 'ws' | 'nonws' | 'other';
interface GroupFrame {
  hasQuantifier: boolean;
  hasAlternation: boolean;
  segNonWs: number;
  segWs: number;
  segOther: number;
}
interface ParsedQuantifier {
  end: number;
  min: number;
  unbounded: boolean;
  repeating: boolean;
}

function readQuantifier(pattern: string, start: number): ParsedQuantifier | null | 'invalid' {
  const ch = pattern[start];
  if (ch === undefined) return null;
  let end = start + 1;
  let min = 0;
  let max = Number.POSITIVE_INFINITY;
  if (ch === '+') min = 1;
  else if (ch === '?') max = 1;
  else if (ch === '{') {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(start));
    if (!m) return null;
    min = Number(m[1]);
    max = m[2] === undefined ? min : m[2] === '' ? Number.POSITIVE_INFINITY : Number(m[2]);
    if (!Number.isFinite(min) || min > MAX_REGEX_REPEAT_BOUND || (Number.isFinite(max) && (max > MAX_REGEX_REPEAT_BOUND || max < min))) {
      return 'invalid';
    }
    end = start + m[0].length;
  } else if (ch !== '*') {
    return null;
  }
  if (pattern[end] === '?') end += 1;
  const trailing = pattern[end];
  if (trailing === '*' || trailing === '+' || trailing === '?' || trailing === '{') return 'invalid';
  const unbounded = !Number.isFinite(max);
  return { end, min, unbounded, repeating: unbounded || max > 1 };
}

function resetSegment(frame: GroupFrame): void {
  frame.segNonWs = 0;
  frame.segWs = 0;
  frame.segOther = 0;
}

function recordUnbounded(frame: GroupFrame, atomClass: AtomClass, min: number): boolean {
  if (atomClass === 'nonws') {
    if (min > 0) frame.segWs = 0;
    frame.segNonWs += 1;
  } else if (atomClass === 'ws') {
    if (min > 0) frame.segNonWs = 0;
    frame.segWs += 1;
  } else {
    frame.segOther += 1;
  }
  return frame.segNonWs < 3 && frame.segWs < 3 && frame.segOther < 2 && frame.segNonWs + frame.segWs + frame.segOther < 4;
}

function skipEscape(pattern: string, i: number): { nextIdx: number; atomClass: AtomClass } | null {
  if (i + 1 >= pattern.length) return null;
  const next = pattern[i + 1]!;
  if ((next >= '1' && next <= '9') || next === 'k') return null;
  const atomClass: AtomClass = next === 's' ? 'ws' : next === 'd' || next === 'w' || next === 'S' ? 'nonws' : 'other';
  if (next === 'x' && /^[0-9a-fA-F]{2}/.test(pattern.slice(i + 2, i + 4))) return { nextIdx: i + 4, atomClass };
  if (next === 'u') {
    if (pattern[i + 2] === '{') {
      const close = pattern.indexOf('}', i + 3);
      return close < 0 ? null : { nextIdx: close + 1, atomClass };
    }
    if (/^[0-9a-fA-F]{4}/.test(pattern.slice(i + 2, i + 6))) return { nextIdx: i + 6, atomClass };
  }
  if (next === 'p' || next === 'P') {
    const close = pattern.indexOf('}', i + 2);
    return pattern[i + 2] !== '{' || close < 0 ? null : { nextIdx: close + 1, atomClass };
  }
  if (next === 'c' && i + 2 < pattern.length && /[A-Za-z]/.test(pattern[i + 2]!)) return { nextIdx: i + 3, atomClass };
  return { nextIdx: i + 2, atomClass };
}

export function isSafeCustomRegexPattern(pattern: string): boolean {
  if (typeof pattern !== 'string' || !pattern || pattern.length > MAX_CUSTOM_REGEX_LENGTH || pattern.includes('\0')) return false;
  const stack: GroupFrame[] = [{ hasQuantifier: false, hasAlternation: false, segNonWs: 0, segWs: 0, segOther: 0 }];
  let totalUnbounded = 0;
  let unboundedWildcards = 0;

  const applyQuantifier = (frame: GroupFrame, atomClass: AtomClass, isWildcard: boolean, pos: number): number => {
    const q = readQuantifier(pattern, pos);
    if (q === 'invalid') return -1;
    if (!q) {
      resetSegment(frame);
      return pos;
    }
    frame.hasQuantifier = true;
    if (q.unbounded) {
      totalUnbounded += 1;
      if (totalUnbounded > MAX_REGEX_UNBOUNDED_TOTAL) return -1;
      if (isWildcard && ++unboundedWildcards > 1) return -1;
      if (!recordUnbounded(frame, atomClass, q.min)) return -1;
    } else if (q.min > 0) {
      resetSegment(frame);
    }
    return q.end;
  };

  let i = 0;
  while (i < pattern.length) {
    const top = stack[stack.length - 1];
    if (!top) return false;
    const ch = pattern[i]!;
    if (ch === '\\') {
      const esc = skipEscape(pattern, i);
      if (!esc) return false;
      const after = applyQuantifier(top, esc.atomClass, false, esc.nextIdx);
      if (after < 0) return false;
      i = after;
    } else if (ch === '[') {
      let j = i + 1;
      while (j < pattern.length && pattern[j] !== ']') j += pattern[j] === '\\' ? 2 : 1;
      if (j >= pattern.length) return false;
      const inner = pattern.slice(i + 1, j);
      const atomClass: AtomClass = !inner.startsWith('^') && !/[\s]|\\s|\\D|\\W/.test(inner) ? 'nonws' : 'other';
      const after = applyQuantifier(top, atomClass, false, j + 1);
      if (after < 0) return false;
      i = after;
    } else if (ch === '(') {
      if (stack.length >= MAX_REGEX_GROUP_DEPTH) return false;
      if (pattern[i + 1] === '?') {
        if (pattern[i + 2] === ':') i += 3;
        else if (pattern[i + 2] === '<' && pattern[i + 3] !== '=' && pattern[i + 3] !== '!') {
          const gt = pattern.indexOf('>', i + 3);
          if (gt < 0 || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(pattern.slice(i + 3, gt))) return false;
          i = gt + 1;
        } else return false;
      } else i += 1;
      stack.push({ hasQuantifier: false, hasAlternation: false, segNonWs: top.segNonWs, segWs: top.segWs, segOther: top.segOther });
    } else if (ch === '|') {
      top.hasAlternation = true;
      resetSegment(top);
      i += 1;
    } else if (ch === ')') {
      if (stack.length <= 1) return false;
      const closed = stack.pop()!;
      const parent = stack[stack.length - 1]!;
      i += 1;
      const q = readQuantifier(pattern, i);
      if (q === 'invalid') return false;
      if (q) {
        if (q.repeating && (closed.hasQuantifier || closed.hasAlternation)) return false;
        parent.hasQuantifier = true;
        if (closed.hasAlternation) parent.hasAlternation = true;
        if (q.unbounded) {
          totalUnbounded += 1;
          if (totalUnbounded > MAX_REGEX_UNBOUNDED_TOTAL || !recordUnbounded(parent, 'other', q.min)) return false;
        } else if (q.min > 0) resetSegment(parent);
        i = q.end;
      } else {
        if (closed.hasQuantifier) parent.hasQuantifier = true;
        if (closed.hasAlternation) parent.hasAlternation = true;
        parent.segNonWs = closed.segNonWs;
        parent.segWs = closed.segWs;
        parent.segOther = closed.segOther;
      }
    } else if (ch === '^' || ch === '$') {
      i += 1;
      if (readQuantifier(pattern, i) !== null) return false;
      resetSegment(top);
    } else if (ch === '*' || ch === '+' || ch === '?') {
      return false;
    } else {
      const isWildcard = ch === '.';
      const atomClass: AtomClass = isWildcard ? 'other' : /\s/.test(ch) ? 'ws' : 'nonws';
      const after = applyQuantifier(top, atomClass, isWildcard, i + 1);
      if (after < 0) return false;
      i = after;
    }
  }
  return stack.length === 1;
}

export function compileSafeRegex(pattern: string, flags?: string): RegExp | null {
  if (!isSafeCustomRegexPattern(pattern)) return null;
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

export function parseWithCompiledRegex(line: string, stepRe: RegExp | null, lossRe: RegExp | null): TrainProgressEvent | null {
  const clipped = line.length > MAX_REGEX_LINE_LENGTH ? line.slice(0, MAX_REGEX_LINE_LENGTH) : line;
  let step: number | undefined;
  let totalSteps: number | undefined;
  let loss: number | undefined;
  if (stepRe) {
    const sm = clipped.match(stepRe);
    if (sm?.[1]) {
      const s = Number(sm[1]);
      if (Number.isFinite(s)) step = s;
      if (sm[2]) {
        const t = Number(sm[2]);
        if (Number.isFinite(t)) totalSteps = t;
      }
    }
  }
  if (lossRe) {
    const lm = clipped.match(lossRe);
    if (lm?.[1]) {
      const l = Number(lm[1]);
      if (Number.isFinite(l)) loss = l;
    }
  }
  return step === undefined && loss === undefined ? null : { step, totalSteps, loss };
}

export function parseWithCustomRegex(line: string, stepPattern: string, lossPattern: string): TrainProgressEvent | null {
  return parseWithCompiledRegex(line, compileSafeRegex(stepPattern), compileSafeRegex(lossPattern, 'i'));
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

export function redactSecretString(value: string): string {
  return value
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]{0,15}:\/\/)[^/\s@]+@/g, `$1${REDACTED_PLACEHOLDER}@`)
    .replace(
      /("(?:hf_?token|api_?key|access_?key|secret_?key|private_?key|authorization|password|passwd|passphrase|token|secret|cookie|credential)"\s*:\s*")([^"\r\n]*)(")/gi,
      `$1${REDACTED_PLACEHOLDER}$3`,
    )
    .replace(/\b((?:proxy-)?authorization)([ \t]*:[ \t]*)(?:(?:Bearer|Basic)[ \t]+)?([^\s'",;]+)/gi, `$1$2${REDACTED_PLACEHOLDER}`)
    .replace(/\b(Bearer|Basic)([ \t]+)([^\s'",;]+)/gi, `$1$2${REDACTED_PLACEHOLDER}`)
    .replace(
      /(^|[\s?&;,])(hf_?token|api_?key|access_?key|secret_?key|private_?key|password|passwd|passphrase|token|secret|cookie|set-cookie|credential)([ \t]*[=:][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&;,}"']+)/gi,
      `$1$2$3${REDACTED_PLACEHOLDER}`,
    )
    .replace(
      /\b(?:hf_[A-Za-z0-9_-]{4,}|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9._-]{10,}|AKIA[0-9A-Z]{16})\b/g,
      REDACTED_PLACEHOLDER,
    );
}

export function sanitizeForRemoteSpec<T>(value: T): T {
  const seen = new WeakSet<object>();
  const visit = (node: unknown, depth: number): unknown => {
    if (depth > MAX_SANITIZE_DEPTH) return REDACTED_PLACEHOLDER;
    if (typeof node === 'string') return redactSecretString(node);
    if (node === null || typeof node !== 'object') return node;
    if (seen.has(node)) return REDACTED_PLACEHOLDER;
    seen.add(node);
    if (Array.isArray(node)) return node.map((item) => visit(item, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_OWN_KEYS.has(k)) continue;
      out[k] = isSensitiveKey(k) ? REDACTED_PLACEHOLDER : visit(v, depth + 1);
    }
    return out;
  };
  return visit(value, 0) as T;
}
