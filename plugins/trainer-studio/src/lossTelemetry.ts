import { MAX_LOSS_HISTORY_POINTS, type LossHistoryPoint, type TrainingLossAnomaly, type TrainingLossState } from '@stelaxis/plugin-sdk';

export function isFiniteNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function clonePoint(point: LossHistoryPoint): LossHistoryPoint {
  return {
    step: point.step, loss: point.loss,
    ...(isFiniteNum(point.ts) ? { ts: point.ts } : {}),
    ...(isFiniteNum(point.validationLoss) && point.validationLoss >= 0 ? { validationLoss: point.validationLoss } : {}),
  };
}

export function cloneValidLossHistory(raw: readonly LossHistoryPoint[] | undefined): LossHistoryPoint[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((point) => point && isFiniteNum(point.step) && isFiniteNum(point.loss))
    .slice(-MAX_LOSS_HISTORY_POINTS).map(clonePoint);
}

export function appendLossHistory(history: LossHistoryPoint[], incoming: readonly LossHistoryPoint[]): LossHistoryPoint[] {
  for (const point of incoming) {
    if (!isFiniteNum(point.step) || !isFiniteNum(point.loss)) continue;
    const last = history.at(-1);
    if (!last || last.step !== point.step || last.loss !== point.loss) history.push(clonePoint(point));
    else if (isFiniteNum(point.validationLoss)) last.validationLoss = point.validationLoss;
  }
  return history.length > MAX_LOSS_HISTORY_POINTS ? history.slice(-MAX_LOSS_HISTORY_POINTS) : history;
}

const isStep = (step: unknown): step is number =>
  typeof step === 'number' && Number.isSafeInteger(step) && step >= 0;

function readLossAnomaly(value: TrainingLossAnomaly | undefined, currentStep: number): TrainingLossAnomaly | undefined {
  if (!value || value.code !== 'NAN_LOSS' || !isStep(value.firstStep) || !isStep(value.lastStep)
    || value.firstStep + 2 > value.lastStep || value.lastStep > currentStep) return undefined;
  const recoveredAtStep = value.recoveredAtStep;
  if (recoveredAtStep !== undefined && (!isStep(recoveredAtStep) || recoveredAtStep < value.lastStep || recoveredAtStep > currentStep)) {
    return undefined;
  }
  return { code: 'NAN_LOSS', firstStep: value.firstStep, lastStep: value.lastStep,
    ...(recoveredAtStep !== undefined ? { recoveredAtStep } : {}) };
}

export function readLossState(raw: TrainingLossState | undefined): TrainingLossState | undefined {
  if (!raw || !isStep(raw.step) || !Number.isSafeInteger(raw.consecutiveNonFinite)) return undefined;
  const { step, kind, consecutiveNonFinite } = raw;
  const anomalous = (kind === 'nan' || kind === 'inf') && consecutiveNonFinite >= 1
    && consecutiveNonFinite <= 3 && step >= consecutiveNonFinite - 1;
  if (!anomalous && (kind !== 'finite' || consecutiveNonFinite !== 0)) return undefined;
  const lastAnomaly = readLossAnomaly(raw.lastAnomaly, step)
    ?? (anomalous && consecutiveNonFinite === 3 ? { code: 'NAN_LOSS', firstStep: step - 2, lastStep: step } as const : undefined);
  return { step, kind, consecutiveNonFinite, ...(lastAnomaly ? { lastAnomaly } : {}) };
}

export function recordLossState(previous: TrainingLossState | undefined, step: number, kind: TrainingLossState['kind']): TrainingLossState | undefined {
  if (!isStep(step) || (previous && step < previous.step)) return previous;
  if (previous?.step === step && previous.kind === kind) return previous;

  let lastAnomaly = previous?.lastAnomaly;
  if (kind === 'finite') {
    if (lastAnomaly && lastAnomaly.recoveredAtStep === undefined) lastAnomaly = { ...lastAnomaly, recoveredAtStep: step };
    return { step, kind, consecutiveNonFinite: 0, ...(lastAnomaly ? { lastAnomaly } : {}) };
  }

  const extendsStreak = previous !== undefined && step === previous.step + 1;
  const sameAnomalousStep = previous?.step === step && previous.consecutiveNonFinite > 0;
  const consecutiveNonFinite = sameAnomalousStep ? previous.consecutiveNonFinite
    : extendsStreak ? Math.min(3, previous.consecutiveNonFinite + 1) : 1;
  if (consecutiveNonFinite === 3) {
    const continuingAnomaly = lastAnomaly && lastAnomaly.recoveredAtStep === undefined
      && previous?.consecutiveNonFinite === 3 && lastAnomaly.lastStep === previous.step;
    lastAnomaly = {
      code: 'NAN_LOSS', firstStep: continuingAnomaly ? lastAnomaly!.firstStep : step - 2, lastStep: step,
    };
  }
  return { step, kind, consecutiveNonFinite, ...(lastAnomaly ? { lastAnomaly } : {}) };
}
