import {
  readNonFiniteTrainingLoss,
  type CloudDownloadProgress,
  type LossHistoryPoint,
  type RunEventRecord,
  type RunRecord,
  type TrainingEngine,
  type TrainTelemetryEvent,
} from '@stelaxis/plugin-sdk';
import type { SyncedCheckpointRecord } from './checkpointSync.js';
import type { RunDeliveryState } from './delivery.js';
import type {
  AssetPrepSummary,
  DownloadBannerState,
  PreflightActionHint,
  SmokeTestResult,
  TrainerPreflightReport,
} from './preflightTypes.js';
import type { RunFailureKind } from './resumeSpec.js';
import { appendLossHistory, cloneValidLossHistory, isFiniteNum, readLossState, recordLossState } from './lossTelemetry.js';
export { appendLossHistory, cloneValidLossHistory, isFiniteNum } from './lossTelemetry.js';

export { buildPollScript, MAX_PENDING_LINE_CHARS, PENDING_TAIL_KEEP_CHARS } from './monitorPolling.js';

export type RunDownloadSummary = DownloadBannerState | AssetPrepSummary;

export type TrainerRunMetrics = RunRecord['metrics'] & {
  lr?: number;
  vramUsedGb?: number;
  gpuVramGb?: number;
  latestCheckpoint?: string;
  latestCheckpointPath?: string;
  lastSyncedCheckpoint?: SyncedCheckpointRecord | null;
  oomDetected?: boolean;
  failureKind?: RunFailureKind;
  relayEligible?: boolean;
  recoveryTriggeredKey?: string;
  deliveryState?: RunDeliveryState | null;
  observedSamplePaths?: string[];
  preflightReport?: TrainerPreflightReport | null;
  downloadProgress?: CloudDownloadProgress | null;
  downloadSummary?: RunDownloadSummary | null;
  smokeSummary?: SmokeTestResult | null;
  preflightAction?: PreflightActionHint | null;
};

export interface DiscoveredCheckpoint { step: number; remotePath: string; }
export interface DiscoveredSample { step: number; remotePath: string; }
export interface TelemetryBatchResult {
  metricsPatch: TrainerRunMetrics | null;
  newCheckpoints: DiscoveredCheckpoint[];
  newSamples: DiscoveredSample[];
  oomNewlyDetected: boolean;
}
export interface TelemetryTracker {
  consumeLines(
    lines: readonly string[],
    engine: TrainingEngine,
    appendLog: (level: RunEventRecord['level'], message: string, metric?: { step?: number; loss?: number }) => void,
  ): TelemetryBatchResult;
  getLastStep(): number | undefined;
}

function isCleanPathText(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= 1024 && !v.includes('\0') && !/[\r\n]/.test(v);
}

function sanitizeTelemetryEvent(raw: TrainTelemetryEvent | null | undefined): TrainTelemetryEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const out: TrainTelemetryEvent = {};
  let hasAny = false;
  if (isFiniteNum(raw.step) && raw.step >= 0) { out.step = raw.step; hasAny = true; }
  if (isFiniteNum(raw.totalSteps) && raw.totalSteps > 0) { out.totalSteps = raw.totalSteps; hasAny = true; }
  if (isFiniteNum(raw.loss)) { out.loss = raw.loss; hasAny = true; }
  else {
    const issue = readNonFiniteTrainingLoss(raw.lossIssue ?? raw.loss);
    if (issue) { out.lossIssue = issue; hasAny = true; }
  }
  if (isFiniteNum(raw.validationLoss) && raw.validationLoss >= 0) { out.validationLoss = raw.validationLoss; hasAny = true; }
  if (isFiniteNum(raw.lr) && raw.lr >= 0) { out.lr = raw.lr; hasAny = true; }
  if (isFiniteNum(raw.vramUsedGb) && raw.vramUsedGb >= 0) { out.vramUsedGb = raw.vramUsedGb; hasAny = true; }
  if (typeof raw.speedText === 'string' && raw.speedText.trim().length > 0) { out.speedText = raw.speedText.trim(); hasAny = true; }
  if (isCleanPathText(raw.checkpointPath)) { out.checkpointPath = raw.checkpointPath.trim(); hasAny = true; }
  if (isCleanPathText(raw.samplePath)) { out.samplePath = raw.samplePath.trim(); hasAny = true; }
  if (raw.oomDetected === true) { out.oomDetected = true; hasAny = true; }
  return hasAny ? out : null;
}

export function parseEngineTelemetryLine(engine: TrainingEngine, line: string): TrainTelemetryEvent | null {
  if (typeof engine.parseTelemetryLine === 'function') {
    try {
      const parsed = sanitizeTelemetryEvent(engine.parseTelemetryLine(line));
      if (parsed) return parsed;
    } catch { /* fall back to parseLogLine */ }
  }
  if (typeof engine.parseLogLine === 'function') {
    try {
      const prog = engine.parseLogLine(line);
      if (prog) {
        return sanitizeTelemetryEvent({
          step: prog.step, totalSteps: prog.totalSteps, loss: prog.loss, speedText: prog.speedText,
        });
      }
    } catch { return null; }
  }
  return null;
}

export function createTelemetryTracker(
  initialRun?: RunRecord | null,
  sharedSampleDedupe?: Set<string>,
  canRecordArtifactPath: (value: string) => boolean = () => true,
): TelemetryTracker {
  const initialMetrics = (initialRun?.metrics ?? {}) as TrainerRunMetrics;
  let lossHistory = cloneValidLossHistory(initialMetrics.lossHistory);
  let lossState = readLossState(initialMetrics.trainingLossState);
  let lastKnownStep = isFiniteNum(initialMetrics.step) ? initialMetrics.step : undefined;
  let oomAlreadyReported = initialMetrics.oomDetected === true;
  const seenSamples = sharedSampleDedupe ?? new Set<string>();
  for (const item of seenSamples) {
    if (!canRecordArtifactPath(item)) seenSamples.delete(item);
  }
  for (const item of Array.isArray(initialMetrics.observedSamplePaths) ? initialMetrics.observedSamplePaths : []) {
    if (isCleanPathText(item) && canRecordArtifactPath(item)) seenSamples.add(item.trim());
  }
  if (Array.isArray(initialMetrics.samples)) {
    for (const s of initialMetrics.samples) {
      if (s && isCleanPathText(s.remotePath) && canRecordArtifactPath(s.remotePath)) seenSamples.add(s.remotePath.trim());
    }
  }

  return {
    getLastStep: () => lastKnownStep,
    consumeLines(lines, engine, appendLog): TelemetryBatchResult {
      let latestMetric: TrainTelemetryEvent = {};
      let hasProgressMetric = false;
      let latestCheckpoint: string | undefined;
      let oomNewlyDetected = false;
      const startingLossState = lossState;
      const batchLossPoints: LossHistoryPoint[] = [];
      const newCheckpoints: DiscoveredCheckpoint[] = [];
      const newSamples: DiscoveredSample[] = [];

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const ev = parseEngineTelemetryLine(engine, line);
        if (!ev) { appendLog('info', line); continue; }
        const lineHasProgress =
          isFiniteNum(ev.step) || isFiniteNum(ev.totalSteps) || isFiniteNum(ev.loss) ||
          isFiniteNum(ev.lr) || isFiniteNum(ev.vramUsedGb) || ev.speedText !== undefined ||
          ev.lossIssue !== undefined || ev.validationLoss !== undefined;

        if (lineHasProgress) {
          hasProgressMetric = true;
          latestMetric = {
            step: isFiniteNum(ev.step) ? ev.step : latestMetric.step,
            totalSteps: isFiniteNum(ev.totalSteps) ? ev.totalSteps : latestMetric.totalSteps,
            loss: isFiniteNum(ev.loss) ? ev.loss : latestMetric.loss,
            lr: isFiniteNum(ev.lr) ? ev.lr : latestMetric.lr,
            vramUsedGb: isFiniteNum(ev.vramUsedGb) ? ev.vramUsedGb : latestMetric.vramUsedGb,
            speedText: ev.speedText ?? latestMetric.speedText,
          };
          if (isFiniteNum(ev.step)) lastKnownStep = Math.max(lastKnownStep ?? ev.step, ev.step);
          const lossStep = ev.step ?? lastKnownStep;
          const kind = isFiniteNum(ev.loss) ? 'finite' : ev.lossIssue;
          if (kind && ev.step !== undefined) lossState = recordLossState(lossState, ev.step, kind);
          if (ev.step !== undefined && isFiniteNum(ev.loss)) {
            batchLossPoints.push({ step: ev.step, loss: ev.loss, ts: Date.now(),
              ...(ev.validationLoss !== undefined ? { validationLoss: ev.validationLoss } : {}) });
          } else if (ev.validationLoss !== undefined && lossStep !== undefined) {
            const observed = batchLossPoints.findLast((point) => point.step === lossStep)
              ?? lossHistory.findLast((point) => point.step === lossStep);
            if (observed) batchLossPoints.push({ ...observed, validationLoss: ev.validationLoss });
          }
          appendLog('metric', line, { step: ev.step, loss: ev.loss });
        } else {
          appendLog(ev.oomDetected ? 'error' : 'info', line);
        }

        const eventStep = isFiniteNum(ev.step) ? ev.step : (lastKnownStep ?? 0);
        if (ev.checkpointPath && canRecordArtifactPath(ev.checkpointPath)) {
          // A repeated report may refer to a completed partial write or new bytes at the same path.
          latestCheckpoint = ev.checkpointPath;
          newCheckpoints.push({ step: eventStep, remotePath: ev.checkpointPath });
        }
        if (ev.samplePath && canRecordArtifactPath(ev.samplePath) && !seenSamples.has(ev.samplePath)) {
          seenSamples.add(ev.samplePath);
          newSamples.push({ step: eventStep, remotePath: ev.samplePath });
        }
        if (ev.oomDetected && !oomAlreadyReported) {
          oomAlreadyReported = true;
          oomNewlyDetected = true;
        }
      }

      if (batchLossPoints.length > 0) lossHistory = appendLossHistory(lossHistory, batchLossPoints);
      if (!hasProgressMetric && !latestCheckpoint && !oomNewlyDetected) {
        return { metricsPatch: null, newCheckpoints, newSamples, oomNewlyDetected };
      }

      const metricsPatch: TrainerRunMetrics = {};
      if (lossState && lossState !== startingLossState) metricsPatch.trainingLossState = lossState;
      if (hasProgressMetric) {
        metricsPatch.message = `训练中：${latestMetric.step ?? '?'}/${latestMetric.totalSteps ?? '?'}${latestMetric.speedText ? ` (${latestMetric.speedText})` : ''}`;
        if (isFiniteNum(latestMetric.step)) metricsPatch.step = latestMetric.step;
        if (isFiniteNum(latestMetric.totalSteps)) metricsPatch.totalSteps = latestMetric.totalSteps;
        if (isFiniteNum(latestMetric.loss)) metricsPatch.loss = latestMetric.loss;
        if (isFiniteNum(latestMetric.lr)) metricsPatch.lr = latestMetric.lr;
        if (isFiniteNum(latestMetric.vramUsedGb)) metricsPatch.vramUsedGb = latestMetric.vramUsedGb;
        if (latestMetric.speedText !== undefined) metricsPatch.speedText = latestMetric.speedText;
        if (batchLossPoints.length > 0 || lossHistory.length > 0 || (isFiniteNum(latestMetric.step) && isFiniteNum(latestMetric.loss))) {
          metricsPatch.lossHistory = lossHistory.map((p) => ({ ...p }));
        }
      }
      if (latestCheckpoint) metricsPatch.latestCheckpoint = latestCheckpoint;
      if (oomNewlyDetected) {
        metricsPatch.oomDetected = true;
        metricsPatch.failureKind = 'oom';
        metricsPatch.relayEligible = false;
        if (!metricsPatch.message) metricsPatch.message = '检测到显存溢出（CUDA OOM）信号';
      }
      return { metricsPatch, newCheckpoints, newSamples, oomNewlyDetected };
    },
  };
}
