export interface AutoStopDecisionInput {
  autoStop: boolean;
  reused: boolean;
  downloadedLocal: boolean;
  syncedDrive: boolean;
  cancelledByUser: boolean;
  stopSessionOnCancel: boolean;
}

/**
 * Zero-data-loss auto-stop guard:
 * - Never auto-stop a reused session unless explicitly requested on cancel.
 * - On normal finish, ONLY auto-stop if at least one persistence path (local download OR Drive sync) succeeded.
 * - On user cancel with stopSession=false, NEVER auto-stop the GPU.
 */
export function shouldAutoStopAfterFinish(input: AutoStopDecisionInput): boolean {
  if (input.cancelledByUser) {
    return input.stopSessionOnCancel;
  }
  if (!input.autoStop || input.reused) return false;
  return input.downloadedLocal || input.syncedDrive;
}

export function estimateTrainingCost(opts: {
  steps: number;
  secPerStepL4: number;
  hardware: string;
}): { estimatedHours: number; estimatedCu: number; rateCuPerHour: number } {
  const speedMultiplier: Record<string, number> = {
    T4: 1.8,
    L4: 1.0,
    G4: 0.75,
    A100: 0.45,
    H100: 0.25,
  };
  const cuRates: Record<string, number> = {
    T4: 1.17,
    L4: 1.96,
    G4: 2.8,
    A100: 6.5,
    H100: 12.0,
  };
  const mult = speedMultiplier[opts.hardware] ?? 1.0;
  const rateCuPerHour = cuRates[opts.hardware] ?? 2.0;
  const estimatedHours = Math.max(0.05, (opts.steps * opts.secPerStepL4 * mult) / 3600);
  const estimatedCu = Math.round(estimatedHours * rateCuPerHour * 10) / 10;
  return {
    estimatedHours: Math.round(estimatedHours * 10) / 10,
    estimatedCu,
    rateCuPerHour,
  };
}
