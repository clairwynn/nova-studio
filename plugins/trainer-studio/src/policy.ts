import path from 'node:path';

export interface AutoStopDecisionInput {
  autoStop: boolean;
  reused: boolean;
  downloadedLocal?: boolean;
  syncedDrive?: boolean;
  cancelledByUser: boolean;
  stopSessionOnCancel: boolean;
  hardware?: string;
  gpuName?: string;
  /** P15 strict delivery gate: staged download + SHA-256 + valid weight verification passed. */
  deliveryVerified?: boolean;
  /** P15 strict archive gate: every required delivery target succeeded without omission. */
  archivedAllRequiredTargets?: boolean;
}

export interface PrelaunchReleaseDecisionInput {
  autoStop: boolean;
  reused: boolean;
  trainingLaunched: boolean;
  cancelledByUser: boolean;
  stopSessionOnCancel: boolean;
  hardware?: string;
  gpuName?: string;
}

const PROTECTED_GPU_RE =
  /(?:^|[^a-z0-9])g4(?:$|[^a-z0-9])|(?:^|[^a-z0-9])rtx[\s_-]*pro[\s_-]*6000(?:$|[^a-z0-9])/i;

/** G4 / RTX PRO 6000 instances are strictly protected from automatic release or auto-stop. */
export function isProtectedGpu(hardware?: string, gpuName?: string): boolean {
  const hw = (hardware ?? '').trim();
  const name = (gpuName ?? '').trim();
  return hw.toUpperCase() === 'G4' || PROTECTED_GPU_RE.test(hw) || PROTECTED_GPU_RE.test(name);
}

/**
 * Zero-data-loss auto-stop guard (P15 fail-closed):
 * - Protected G4 / RTX PRO 6000 instances are NEVER auto-stopped or released.
 * - On user cancel, honors explicit `stopSessionOnCancel` for non-protected GPUs
 *   (caller-side cancel routes & finishCancelledRun also guard reused sessions).
 * - On normal/graceful finish, never auto-stop when `!autoStop`, `reused`, or protected GPU.
 * - When either `deliveryVerified` or `archivedAllRequiredTargets` is present on `input`,
 *   strictly requires BOTH `deliveryVerified === true && archivedAllRequiredTargets === true`
 *   (fail-closed when either is false or undefined).
 * - When neither P15 gate field is present, preserves legacy `downloadedLocal || syncedDrive`.
 */
export function shouldAutoStopAfterFinish(input: AutoStopDecisionInput): boolean {
  if (isProtectedGpu(input.hardware, input.gpuName)) return false;
  if (input.cancelledByUser) return Boolean(input.stopSessionOnCancel);
  if (!input.autoStop || input.reused) return false;
  const hasStrictDeliveryGates =
    'deliveryVerified' in input || 'archivedAllRequiredTargets' in input;
  if (hasStrictDeliveryGates) {
    return input.deliveryVerified === true && input.archivedAllRequiredTargets === true;
  }
  return Boolean(input.downloadedLocal || input.syncedDrive);
}

/** Never auto-release protected G4 or reused sessions on pre-launch failure. */
export function shouldReleaseOnPrelaunchFailure(input: PrelaunchReleaseDecisionInput): boolean {
  if (isProtectedGpu(input.hardware, input.gpuName)) return false;
  if (input.cancelledByUser) return Boolean(input.stopSessionOnCancel);
  return Boolean(!input.reused && !input.trainingLaunched && input.autoStop);
}

/** Requires at least one extracted file (`fileCount > 0`) to count as valid download. */
export function isDownloadNonEmpty(result: { downloadedBytes: number; fileCount: number }): boolean {
  return result.fileCount > 0 && result.downloadedBytes > 0;
}

/** Sanitizes user-supplied jobName for safe local and remote POSIX paths. */
export function sanitizeJobName(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.{2,}/g, '_')
    .slice(0, 64);
  if (cleaned) return cleaned;
  return fallback.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'nova_run';
}

/** Confines localOutputDir strictly inside outputRoot (blocks path traversal). */
export function resolveSafeLocalOutputDir(outputRoot: string, safeJobName: string): string {
  const root = path.resolve(outputRoot);
  const candidate = path.resolve(root, safeJobName);
  const rel = path.relative(root, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`非法本地输出目录名：${safeJobName}`);
  }
  return candidate;
}

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const SPEED_MULTIPLIER: Readonly<Record<string, number>> = {
  T4: 1.8, L4: 1.0, G4: 0.75, A100: 0.45, H100: 0.25, V5E1: 0.8, V6E1: 0.5, CPU: 8.0,
};
const CU_RATES: Readonly<Record<string, number>> = {
  T4: 1.07, L4: 1.54, G4: 11.2, A100: 9.59, H100: 18.05, V5E1: 1.8, V6E1: 3.6, CPU: 0.0,
};

export function estimateTrainingCost(opts: {
  steps: number;
  secPerStepL4: number;
  hardware: string;
}): { estimatedHours: number; estimatedCu: number; rateCuPerHour: number } {
  const mult = SPEED_MULTIPLIER[opts.hardware] ?? 1.0;
  const rateCuPerHour = CU_RATES[opts.hardware] ?? 2.0;
  const estimatedHours = Math.max(0.05, (opts.steps * opts.secPerStepL4 * mult) / 3600);
  const estimatedCu = Math.round(estimatedHours * rateCuPerHour * 10) / 10;
  return {
    estimatedHours: Math.round(estimatedHours * 10) / 10,
    estimatedCu,
    rateCuPerHour,
  };
}
