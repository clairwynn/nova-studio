import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  estimateTrainingCost,
  isDownloadNonEmpty,
  resolveSafeLocalOutputDir,
  sanitizeJobName,
  shouldAutoStopAfterFinish,
} from '../src/policy.js';

describe('trainer-studio invariants', () => {
  it('enforces zero-data-loss auto-stop guard across all completion/cancel cases', () => {
    // Empty 10KB PAX tar (fileCount === 0) must NEVER count as downloadedLocal!
    expect(isDownloadNonEmpty({ downloadedBytes: 10240, fileCount: 0 })).toBe(false);
    expect(isDownloadNonEmpty({ downloadedBytes: 10240, fileCount: 2 })).toBe(true);

    // Normal finish: must NOT stop if both local download & Drive sync failed
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: false,
        downloadedLocal: false,
        syncedDrive: false,
        cancelledByUser: false,
        stopSessionOnCancel: false,
      }),
    ).toBe(false);

    // Normal finish: safe to stop if local download succeeded
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: false,
        downloadedLocal: true,
        syncedDrive: false,
        cancelledByUser: false,
        stopSessionOnCancel: false,
      }),
    ).toBe(true);

    // Reused session: never auto-stop on normal finish
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: true,
        downloadedLocal: true,
        syncedDrive: true,
        cancelledByUser: false,
        stopSessionOnCancel: false,
      }),
    ).toBe(false);

    // User cancel with stopSession=false: NEVER destroy kept GPU!
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: false,
        downloadedLocal: false,
        syncedDrive: false,
        cancelledByUser: true,
        stopSessionOnCancel: false,
      }),
    ).toBe(false);

    // User cancel with stopSession=true: honor explicit release even on reused session
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: true,
        downloadedLocal: false,
        syncedDrive: false,
        cancelledByUser: true,
        stopSessionOnCancel: true,
      }),
    ).toBe(true);
  });

  it('sanitizes jobName against path traversal and shell single-quote injection', () => {
    const safe = sanitizeJobName("../../evil'; rm -rf /", 'fallback_job');
    expect(safe).not.toContain('..');
    expect(safe).not.toContain('/');
    expect(safe).not.toContain("'");
    expect(safe).not.toContain(';');

    const root = path.resolve('data/output');
    const out = resolveSafeLocalOutputDir(root, safe);
    expect(out.startsWith(root + path.sep)).toBe(true);
  });

  it('estimates L4 training hours and published CU budget accurately', () => {
    const est = estimateTrainingCost({ steps: 1000, secPerStepL4: 7.5, hardware: 'L4' });
    expect(est.estimatedHours).toBeCloseTo(2.1, 1);
    expect(est.rateCuPerHour).toBeCloseTo(1.54, 2);
    expect(est.estimatedCu).toBeCloseTo(3.2, 1);
  });
});
