import { readNonFiniteTrainingLoss, type TrainProgressEvent, type TrainTelemetryEvent } from '@stelaxis/plugin-sdk';

export const MAX_TELEMETRY_LINE_LENGTH = 262_144;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

const LOSS_RE = /\b(?:avr_|avg_|train_)?loss\s*[:=]\s*([+-]?(?:nan|inf(?:inity)?|(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?))(?![\w.])/i;
const VALIDATION_LOSS_RE = /\b(?:validation|val|eval)[ _-]loss\s*[:=]\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?)(?![\w.])/i;
const LR_RE = /(?:\b(?:lr|learning_rate))\s*[:=]\s*([0-9]+(?:\.[0-9]+)?(?:e[-+]?\d+)?)/i;
const SPEED_RE = /([0-9]+(?:\.[0-9]+)?\s*(?:s\/it|it\/s))/i;
const STEP_RATIO_RE = /(?<![\d/])(?:\bstep\s*[:=]?\s*|\|\s*)?(\d+)\s*\/\s*(\d+)(?![\d/])/i;
const STEP_SINGLE_RE = /\bstep\s*[:=]\s*(\d+)\b/i;
const TIMING_BRACKET_RE = /\[\d+:\d+(?::\d+)?</;
const TQDM_PCT_RE = /%\s*\|/;

const VRAM_UNIT_RE =
  /\b(?:vram(?:_used|_gb)?|gpu[_\s-]?mem(?:ory)?|cuda[_\s-]?mem(?:ory)?|mem(?:ory)?(?:_used)?)\s*[:=]?\s*([0-9]+(?:\.[0-9]+)?)\s*(?:\/\s*[0-9]+(?:\.[0-9]+)?\s*)?(gb|gib|mb|mib|g)\b/i;
const VRAM_GB_FIELD_RE = /\bvramUsedGb\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)\b/i;

const OOM_RE =
  /(?:cuda\s+out\s+of\s+memory|cuda\s+oom|torch(?:\.cuda)?\.outofmemoryerror|\boutofmemoryerror\b|cudnn_status_alloc_failed|cublas_status_alloc_failed|hip\s+out\s+of\s+memory|oom[\s_-]*killer|killed\s+by\s+oom|runtimeerror:[^\n]{0,80}out\s+of\s+memory)/i;

const DOWNLOAD_NOISE_RE =
  /\b(?:fetching|downloading|uploading|shard|shards|loading\s+checkpoint\s+shards|checkpoint\s+shards)\b/i;

const CHECKPOINT_CTX_RE = /\b(?:sav(?:e|ed|ing)|checkpoint|ckpt|wrote|export(?:ed|ing))\b/i;
const CHECKPOINT_EXT_RE = /\.(?:safetensors|ckpt|pt|bin)(?=$|[\s"'`,;)\]}])/i;
const CHECKPOINT_PATH_RE = /((?:\/|[A-Za-z]:\\)[^\s"'<>|]{1,512}?\.(?:safetensors|ckpt|pt|bin))(?=$|[\s"'`,;)\]}])/i;

const SAMPLE_CTX_RE = /\b(?:sample|samples|preview|saved\s+image|generating\s+sample|wrote\s+image)\b/i;
const SAMPLE_EXT_RE = /\.(?:png|jpg|jpeg|webp)(?=$|[\s"'`,;)\]}])/i;
const SAMPLE_PATH_RE = /((?:\/|[A-Za-z]:\\)[^\s"'<>|]{1,512}?\.(?:png|jpg|jpeg|webp))(?=$|[\s"'`,;)\]}])/i;

function parseFinite(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function parseVramUsedGb(line: string): number | undefined {
  const m = line.match(VRAM_UNIT_RE);
  if (m) {
    const value = parseFinite(m[1]);
    const unit = (m[2] ?? '').toLowerCase();
    if (value === undefined || value < 0) return undefined;
    if (unit === 'mb' || unit === 'mib') {
      return Math.round((value / 1024) * 1000) / 1000;
    }
    return Math.round(value * 1000) / 1000;
  }
  const direct = line.match(VRAM_GB_FIELD_RE);
  if (direct) {
    const value = parseFinite(direct[1]);
    if (value !== undefined && value >= 0) return Math.round(value * 1000) / 1000;
  }
  return undefined;
}

function extractPath(line: string, ctxRe: RegExp, extRe: RegExp, pathRe: RegExp): string | undefined {
  if (!ctxRe.test(line)) return undefined;
  if (/\bloading\s+checkpoint\s+shards\b/i.test(line)) return undefined;
  const ext = extRe.exec(line);
  if (!ext) return undefined;
  const start = Math.max(0, ext.index - 512);
  const windowText = line.slice(start, ext.index + ext[0].length);
  const m = windowText.match(pathRe);
  return m?.[1];
}

export function parseHeadlessTelemetryLine(rawLine: string): TrainTelemetryEvent | null {
  if (typeof rawLine !== 'string' || rawLine.length === 0) return null;
  const bounded =
    rawLine.length > MAX_TELEMETRY_LINE_LENGTH
      ? rawLine.slice(-MAX_TELEMETRY_LINE_LENGTH)
      : rawLine;
  const stripped = bounded.includes('\u001b') ? bounded.replace(ANSI_ESCAPE_RE, '') : bounded;
  const line = stripped.trim();
  if (!line) return null;

  const validationMatch = line.match(VALIDATION_LOSS_RE);
  const validationLoss = parseFinite(validationMatch?.[1]);
  const lossMatch = (validationMatch ? line.replace(VALIDATION_LOSS_RE, '') : line).match(LOSS_RE);
  const lrMatch = line.match(LR_RE);
  const speedMatch = line.match(SPEED_RE);
  const vramUsedGb = parseVramUsedGb(line);
  const oomDetected = OOM_RE.test(line);
  const checkpointPath = extractPath(line, CHECKPOINT_CTX_RE, CHECKPOINT_EXT_RE, CHECKPOINT_PATH_RE);
  const samplePath = extractPath(line, SAMPLE_CTX_RE, SAMPLE_EXT_RE, SAMPLE_PATH_RE);

  const isDownloadNoise =
    DOWNLOAD_NOISE_RE.test(line) && !lossMatch && !lrMatch && !/\bstep\b/i.test(line);

  const hasProgressContext =
    !isDownloadNoise &&
    (TQDM_PCT_RE.test(line) ||
      /\bstep\b/i.test(line) ||
      Boolean(speedMatch) ||
      Boolean(lossMatch) ||
      Boolean(lrMatch) ||
      TIMING_BRACKET_RE.test(line));

  let step: number | undefined;
  let totalSteps: number | undefined;
  if (hasProgressContext) {
    const ratioMatch = line.match(STEP_RATIO_RE);
    if (ratioMatch) {
      const s = parseFinite(ratioMatch[1]);
      const t = parseFinite(ratioMatch[2]);
      if (s !== undefined && s >= 0) step = s;
      if (t !== undefined && t > 0) totalSteps = t;
    } else {
      const singleMatch = line.match(STEP_SINGLE_RE);
      const s = parseFinite(singleMatch?.[1]);
      if (s !== undefined && s >= 0) step = s;
    }
  }

  const lossToken = lossMatch?.[1];
  const loss = parseFinite(lossToken);
  const lossIssue = lossToken && loss === undefined
    ? readNonFiniteTrainingLoss(lossToken) ?? readNonFiniteTrainingLoss(Number(lossToken)) : undefined;
  const lr = parseFinite(lrMatch?.[1]);
  const speedText = !isDownloadNoise && speedMatch?.[1] ? speedMatch[1] : undefined;

  const event: TrainTelemetryEvent = {};
  let hasField = false;

  if (step !== undefined) {
    event.step = step;
    hasField = true;
  }
  if (totalSteps !== undefined) {
    event.totalSteps = totalSteps;
    hasField = true;
  }
  if (loss !== undefined) {
    event.loss = loss;
    hasField = true;
  }
  if (lossIssue) {
    event.lossIssue = lossIssue;
    hasField = true;
  }
  if (validationLoss !== undefined && validationLoss >= 0) {
    event.validationLoss = validationLoss;
    hasField = true;
  }
  if (lr !== undefined && lr >= 0) {
    event.lr = lr;
    hasField = true;
  }
  if (vramUsedGb !== undefined) {
    event.vramUsedGb = vramUsedGb;
    hasField = true;
  }
  if (speedText !== undefined) {
    event.speedText = speedText;
    hasField = true;
  }
  if (checkpointPath !== undefined) {
    event.checkpointPath = checkpointPath;
    hasField = true;
  }
  if (samplePath !== undefined) {
    event.samplePath = samplePath;
    hasField = true;
  }
  if (oomDetected) {
    event.oomDetected = true;
    hasField = true;
  }

  return hasField ? event : null;
}

export function parseHeadlessProgressLine(line: string): TrainProgressEvent | null {
  const telemetry = parseHeadlessTelemetryLine(line);
  if (!telemetry) return null;
  if (telemetry.step === undefined && telemetry.loss === undefined) return null;
  return {
    step: telemetry.step,
    totalSteps: telemetry.totalSteps,
    loss: telemetry.loss,
    speedText: telemetry.speedText,
  };
}
