import path from 'node:path';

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

/**
 * Prevents empty 10KB PAX tar archives from bypassing the zero-data-loss guard.
 * Requires at least one real extracted file (`fileCount > 0`).
 */
export function isDownloadNonEmpty(result: { downloadedBytes: number; fileCount: number }): boolean {
  return result.fileCount > 0 && result.downloadedBytes > 0;
}

/**
 * Strictly sanitizes a user-supplied jobName so it is safe for both local paths
 * and remote POSIX paths / shell arguments (no traversal, no quotes, no slashes).
 */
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

/**
 * Confines localOutputDir strictly inside outputRoot (blocks path traversal).
 */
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
    T4: 1.07,
    L4: 1.54,
    G4: 11.2,
    A100: 9.59,
    H100: 18.05,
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
