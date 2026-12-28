import { StringDecoder } from 'node:string_decoder';
import { readNonFiniteTrainingLoss, type TrainTelemetryEvent } from '@stelaxis/plugin-sdk';
import {
  compileSafeRegex,
  FORBIDDEN_OWN_KEYS,
  isSafeCustomRegexPattern,
  isSensitiveKey,
  MAX_CUSTOM_REGEX_LENGTH,
  MAX_REGEX_LINE_LENGTH,
  parseWithCompiledRegex,
  parseWithCustomRegex,
  REDACTED_PLACEHOLDER,
  redactSecretString,
  sanitizeForRemoteSpec,
} from './security.js';

export {
  compileSafeRegex,
  isSafeCustomRegexPattern,
  isSensitiveKey,
  MAX_CUSTOM_REGEX_LENGTH,
  MAX_REGEX_LINE_LENGTH,
  parseWithCompiledRegex,
  parseWithCustomRegex,
  REDACTED_PLACEHOLDER,
  redactSecretString,
  sanitizeForRemoteSpec,
};

export const TELEMETRY_PREFIX = '__STELAXIS_TELEMETRY__';
export const MAX_TELEMETRY_LINE_BYTES = 65_536;
export const MAX_SPEED_TEXT_LENGTH = 128;

const MAX_REMOTE_PATH_LENGTH = 1024;
const OOM_LINE_RE =
  /\b(?:cuda|hip|rocm|mps)?\s*out of memory\b|\bOutOfMemoryError\b|\bCUBLAS_STATUS_ALLOC_FAILED\b/i;

export function isTelemetryPrefixedLine(line: string): boolean {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith(TELEMETRY_PREFIX)) return false;
  const next = trimmed[TELEMETRY_PREFIX.length];
  return next === undefined || next === ' ' || next === '\t';
}

export function detectOomLine(line: string): boolean {
  const clipped = line.length > MAX_REGEX_LINE_LENGTH ? line.slice(0, MAX_REGEX_LINE_LENGTH) : line;
  return OOM_LINE_RE.test(clipped);
}

const WINDOWS_ABS_PATH_RE = /^[A-Za-z]:\//;

function isSafeRemotePosixPath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_REMOTE_PATH_LENGTH ||
    value.includes('..') ||
    value.includes('\\') ||
    value.includes('\0') ||
    /[\r\n]/.test(value)
  ) {
    return false;
  }
  return value.startsWith('/') || WINDOWS_ABS_PATH_RE.test(value);
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export function parseTelemetryLine(line: string): TrainTelemetryEvent | null {
  if (typeof line !== 'string' || line.length === 0) return null;
  if (line.length > MAX_TELEMETRY_LINE_BYTES || Buffer.byteLength(line, 'utf8') > MAX_TELEMETRY_LINE_BYTES) {
    return null;
  }
  if (!isTelemetryPrefixedLine(line)) {
    return detectOomLine(line) ? { oomDetected: true } : null;
  }
  const payload = line.trimStart().slice(TELEMETRY_PREFIX.length).trim();
  if (!payload) return null;
  let parsed: unknown;
  try {
    // Python emitters may write bare NaN/Infinity. Preserve the loss signal without changing quoted strings.
    const json = payload.replace(/"(?:[^"\\]|\\.)*"|(-?Infinity|\bNaN\b)/g, (token, nonFinite: string | undefined) =>
      nonFinite ? JSON.stringify(nonFinite) : token);
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  for (const key of FORBIDDEN_OWN_KEYS) {
    if (Object.prototype.hasOwnProperty.call(rec, key)) return null;
  }

  const out: TrainTelemetryEvent = {};
  let hasField = false;

  if (Object.prototype.hasOwnProperty.call(rec, 'step') && rec.step !== undefined) {
    if (typeof rec.step !== 'number' || !Number.isInteger(rec.step) || rec.step < 0) return null;
    out.step = rec.step;
    hasField = true;
  }
  if (rec.totalSteps !== undefined && !isPositiveInt(rec.totalSteps)) return null;
  if (rec.total !== undefined && !isPositiveInt(rec.total)) return null;
  const totalSteps = rec.totalSteps !== undefined ? rec.totalSteps : rec.total;
  if (totalSteps !== undefined) {
    out.totalSteps = totalSteps;
    hasField = true;
  }
  const lossIssue = readNonFiniteTrainingLoss(rec.loss ?? rec.lossIssue);
  if (rec.loss !== undefined || rec.lossIssue !== undefined) {
    if (lossIssue) out.lossIssue = lossIssue;
    else if (isNonNegativeFinite(rec.loss)) out.loss = rec.loss;
    else return null;
    hasField = true;
  }
  for (const key of ['lr', 'vramUsedGb', 'validationLoss'] as const) {
    const val = rec[key];
    if (val !== undefined) {
      if (!isNonNegativeFinite(val)) return null;
      out[key] = val;
      hasField = true;
    }
  }
  if (rec.speedText !== undefined) {
    if (typeof rec.speedText !== 'string' || rec.speedText.length > MAX_SPEED_TEXT_LENGTH || rec.speedText.includes('\0')) {
      return null;
    }
    out.speedText = rec.speedText;
    hasField = true;
  }
  if (rec.checkpointPath !== undefined && !isSafeRemotePosixPath(rec.checkpointPath)) return null;
  if (rec.checkpoint !== undefined && !isSafeRemotePosixPath(rec.checkpoint)) return null;
  const checkpointPath = rec.checkpointPath !== undefined ? rec.checkpointPath : rec.checkpoint;
  if (checkpointPath !== undefined) {
    out.checkpointPath = checkpointPath;
    hasField = true;
  }
  if (rec.samplePath !== undefined && !isSafeRemotePosixPath(rec.samplePath)) return null;
  if (rec.sample !== undefined && !isSafeRemotePosixPath(rec.sample)) return null;
  const samplePath = rec.samplePath !== undefined ? rec.samplePath : rec.sample;
  if (samplePath !== undefined) {
    out.samplePath = samplePath;
    hasField = true;
  }
  if (rec.oomDetected !== undefined) {
    if (typeof rec.oomDetected !== 'boolean') return null;
    out.oomDetected = rec.oomDetected;
    hasField = true;
  }
  return hasField ? out : null;
}

export interface TelemetryLineBuffer {
  push(chunk: string | Uint8Array): TrainTelemetryEvent[];
  flush(): TrainTelemetryEvent[];
  reset(): void;
}

export function createTelemetryLineBuffer(
  parser: (line: string) => TrainTelemetryEvent | null = parseTelemetryLine,
): TelemetryLineBuffer {
  let decoder = new StringDecoder('utf8');
  let pending = '';
  let droppingOversized = false;

  const consumeText = (text: string, events: TrainTelemetryEvent[]): void => {
    let cursor = 0;
    while (cursor < text.length) {
      const nl = text.indexOf('\n', cursor);
      if (nl < 0) {
        const tail = text.slice(cursor);
        if (!droppingOversized) {
          if (pending.length + tail.length > MAX_TELEMETRY_LINE_BYTES) {
            pending = '';
            droppingOversized = true;
          } else {
            pending += tail;
          }
        }
        return;
      }
      const segment = text.slice(cursor, nl);
      cursor = nl + 1;
      if (droppingOversized) {
        droppingOversized = false;
        pending = '';
        continue;
      }
      const rawLine = pending.length > 0 ? pending + segment : segment;
      pending = '';
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.length > 0 && line.length <= MAX_TELEMETRY_LINE_BYTES) {
        const ev = parser(line);
        if (ev) events.push(ev);
      }
    }
  };

  return {
    push(chunk) {
      const events: TrainTelemetryEvent[] = [];
      const text = typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk));
      if (text) consumeText(text, events);
      return events;
    },
    flush() {
      const events: TrainTelemetryEvent[] = [];
      const tail = decoder.end();
      if (tail) consumeText(tail, events);
      if (!droppingOversized && pending.length > 0) {
        const line = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
        if (line.length > 0 && line.length <= MAX_TELEMETRY_LINE_BYTES) {
          const ev = parser(line);
          if (ev) events.push(ev);
        }
      }
      pending = '';
      droppingOversized = false;
      decoder = new StringDecoder('utf8');
      return events;
    },
    reset() {
      pending = '';
      droppingOversized = false;
      decoder = new StringDecoder('utf8');
    },
  };
}
