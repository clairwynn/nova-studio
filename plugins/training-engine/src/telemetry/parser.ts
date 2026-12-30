import {
  MAX_TRAIN_TELEMETRY_BYTES, STELAXIS_TELEMETRY_PREFIX, TrainTelemetryEventV3Schema,
  parseStelaxisTelemetryLine, type TrainProgressEvent, type TrainTelemetryEventV3,
} from '@stelaxis/plugin-sdk';
import { compileSafeRegex, parseWithCompiledRegex } from './safeRegex.js';
import { readRuntimeDiagnosticLine } from './diagnostics.js';

export function createTelemetryParser(patterns?: { stepRegex?: string; lossRegex?: string }) {
  const step = patterns?.stepRegex ? compileSafeRegex(patterns.stepRegex) : null;
  const loss = patterns?.lossRegex ? compileSafeRegex(patterns.lossRegex, 'i') : null;
  if ((patterns?.stepRegex && !step) || (patterns?.lossRegex && !loss)) throw new Error('进度正则无效');
  return (line: string): TrainTelemetryEventV3 | null => {
    if (typeof line !== 'string' || line.length > MAX_TRAIN_TELEMETRY_BYTES) return null;
    if (line.trimStart().startsWith(STELAXIS_TELEMETRY_PREFIX)) return parseStelaxisTelemetryLine(line);
    if (Buffer.byteLength(line) > MAX_TRAIN_TELEMETRY_BYTES) return null;
    const diagnostic = readRuntimeDiagnosticLine(line);
    if (diagnostic) return diagnostic;
    if (!step && !loss) return null;
    const progress = parseWithCompiledRegex(line, step, loss);
    const parsed = TrainTelemetryEventV3Schema.safeParse(progress);
    return parsed.success ? parsed.data : null;
  };
}

export const parseTelemetryLine = createTelemetryParser();

export function parseLogLine(line: string): TrainProgressEvent | null {
  const event = parseTelemetryLine(line);
  if (!event || [event.step, event.totalSteps, event.loss, event.speedText].every((entry) => entry === undefined)) return null;
  return { step: event.step, totalSteps: event.totalSteps, loss: event.loss, speedText: event.speedText };
}
