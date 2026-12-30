import type { TrainTelemetryEventV3 } from '@stelaxis/plugin-sdk';

export const MAX_CUSTOM_REGEX_LENGTH = 256;
export const MAX_REGEX_LINE_LENGTH = 2048;

export const DEFAULT_TEMPLATE_REGEXES = {
  stepRegex: String.raw`\b(?:step|steps)\s*[:= ]\s*(\d+)(?:\s*/\s*(\d+))?`,
  lossRegex: String.raw`\b(?:loss|train_loss)\s*[:=]\s*([0-9.eE+-]+)`,
} as const;

const MAX_REGEX_GROUP_DEPTH = 6;
const MAX_REGEX_REPEAT_BOUND = 64;
const MAX_REGEX_UNBOUNDED_TOTAL = 8;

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

export function parseWithCompiledRegex(line: string, stepRe: RegExp | null, lossRe: RegExp | null): TrainTelemetryEventV3 | null {
  const clipped = line.length > MAX_REGEX_LINE_LENGTH ? line.slice(0, MAX_REGEX_LINE_LENGTH) : line;
  let step: number | undefined;
  let totalSteps: number | undefined;
  let loss: number | undefined;
  if (stepRe) {
    const sm = clipped.match(stepRe);
    if (sm?.[1]) {
      const s = Number(sm[1]);
      if (Number.isSafeInteger(s) && s >= 0) step = s;
      if (sm[2]) {
        const t = Number(sm[2]);
        if (Number.isSafeInteger(t) && t > 0) totalSteps = t;
      }
    }
  }
  if (lossRe) {
    const lm = clipped.match(lossRe);
    if (lm?.[1]) {
      const l = Number(lm[1]);
      if (Number.isFinite(l) && l >= 0) loss = l;
    }
  }
  const read = (pattern: RegExp) => {
    const raw = pattern.exec(clipped)?.[1];
    const numeric = raw === undefined ? NaN : Number(raw);
    return Number.isFinite(numeric) && numeric >= 0 ? numeric : undefined;
  };
  const numeric = String.raw`(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)`;
  const field = (tag: string, sep = '[:=]') => read(new RegExp('\\b(?:' + tag + ')\\s*' + sep + '\\s*' + numeric, 'i'));
  const epoch = field('epoch', '[:= ]');
  const speed = /\d+(?:\.\d+)?\s*(?:it\/s|s\/it|steps?\/s)\b/i.exec(clipped)?.[0];
  const result = { step, totalSteps, loss, lr:field('lr|learning_rate'), gradNorm:field('grad_norm|gradnorm'),
    vramUsedGb:field('vram|vram_used_gb'), etaSec:field('eta|eta_sec'),
    epoch:epoch !== undefined && Number.isSafeInteger(epoch) ? epoch : undefined, speedText:speed };
  return Object.values(result).some(value => value !== undefined) ? result : null;
}
