import path from 'node:path';
import type { PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import { normalizeArtifactRelPath } from './artifactPolicy.js';
import { realOrRes } from './deliveryFiles.js';
import { isDeliveryRequirements, type DeliveryRequirements } from './deliveryRequirements.js';
import type { DeliveryTargetId, DeliveryTargetFailure, RunDeliveryState } from './delivery.js';
import type { TrainerRunMetrics } from './monitor.js';

const VALID_TARGETS: ReadonlySet<string> = new Set<DeliveryTargetId>(['local', 'remote_drive', 'storage_local', 'comfy_lora', 'cloud_drive']);
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export function readRunDeliveryState(run: RunRecord | null | undefined): RunDeliveryState | null {
  const raw = (run?.metrics as (TrainerRunMetrics & { deliveryState?: unknown }) | undefined)?.deliveryState;
  if (!isRec(raw) || typeof raw.deliveryVerified !== 'boolean' || typeof raw.archivedAllRequiredTargets !== 'boolean') return null;
  const toT = (v: unknown): DeliveryTargetId[] => Array.isArray(v) ? v.filter((x): x is DeliveryTargetId => typeof x === 'string' && VALID_TARGETS.has(x)) : [];
  const failed = Array.isArray(raw.failedTargets) ? raw.failedTargets.filter((x): x is DeliveryTargetFailure => isRec(x) && typeof x.target === 'string' && VALID_TARGETS.has(x.target) && typeof x.error === 'string') : [];
  const pw = isRec(raw.primaryWeight) && typeof raw.primaryWeight.file === 'string' && typeof raw.primaryWeight.bytes === 'number' && typeof raw.primaryWeight.sha256 === 'string' ? { file: raw.primaryWeight.file, bytes: raw.primaryWeight.bytes, sha256: raw.primaryWeight.sha256 } : undefined;
  return {
    deliveryVerified: raw.deliveryVerified, archivedAllRequiredTargets: raw.archivedAllRequiredTargets,
    requiredTargets: toT(raw.requiredTargets), completedTargets: toT(raw.completedTargets), failedTargets: failed,
    ...(typeof raw.manifestPath === 'string' ? { manifestPath: raw.manifestPath } : {}), ...(pw ? { primaryWeight: pw } : {}),
    ...(typeof raw.totalWeightBytes === 'number' ? { totalWeightBytes: raw.totalWeightBytes } : {}),
    loraFiles: Array.isArray(raw.loraFiles) ? raw.loraFiles.filter((x): x is string => typeof x === 'string') : [],
    comfyImported: Boolean(raw.comfyImported), deliveredEventEmitted: Boolean(raw.deliveredEventEmitted), retryable: Boolean(raw.retryable),
    ...(typeof raw.deliveredAt === 'string' ? { deliveredAt: raw.deliveredAt } : {}),
    ...(isDeliveryRequirements(raw.requirements) ? { requirements: raw.requirements } : {}),
    ...(typeof raw.manifestSha256 === 'string' && /^[0-9a-f]{64}$/.test(raw.manifestSha256) ? { manifestSha256: raw.manifestSha256 } : {}),
  };
}

export function resolveOutputRoot(ctx: PluginContext, explicitRoot?: string): string {
  if (typeof explicitRoot === 'string' && explicitRoot.trim()) return path.resolve(explicitRoot.trim());
  try { const c = typeof ctx.settings?.getCore === 'function' ? ctx.settings.getCore<string>('outputDir', '') : ''; if (typeof c === 'string' && c.trim()) return path.resolve(c.trim()); } catch { /* ignore */ }
  return typeof ctx.appDataRoot === 'string' && ctx.appDataRoot.trim() ? path.resolve(ctx.appDataRoot, 'output') : '';
}
export function toDeliveredLoraPaths(relWeights: readonly string[], localOutputDir: string, outputRoot: string): string[] {
  const relDir = outputRoot ? path.relative(realOrRes(outputRoot), realOrRes(localOutputDir)).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
  const inside = Boolean(relDir) && !relDir.startsWith('..') && !path.isAbsolute(relDir);
  return relWeights.map((raw) => { const c = normalizeArtifactRelPath(raw); return !c ? '' : inside ? `${relDir}/${c}` : c; }).filter(Boolean);
}
export function safeDeliveryRequirements(requirements: DeliveryRequirements, safePath: (value: string) => boolean): DeliveryRequirements | undefined {
  const { remoteOutputDir, remoteRunDir, localOutputDir, driveOutputDir, gracefulWeightPolicy } = requirements;
  if ([remoteOutputDir, remoteRunDir, localOutputDir, driveOutputDir].some((p) => p && !safePath(p))) return undefined;
  const resume = requirements.resumeInputFingerprint;
  if (resume && (!safePath(resume.baseName) || (resume.remoteRelPath && !safePath(resume.remoteRelPath)))) return undefined;
  return {
    ...requirements,
    expectedSamplePaths: requirements.expectedSamplePaths.filter(safePath),
    excludeWeightFingerprints: requirements.excludeWeightFingerprints.filter((entry) => !entry.relPath || safePath(entry.relPath)),
    ...(gracefulWeightPolicy ? { gracefulWeightPolicy: {
      ...gracefulWeightPolicy, knownBeforeStop: gracefulWeightPolicy.knownBeforeStop.filter(safePath),
      expectedCheckpoint: safePath(gracefulWeightPolicy.expectedCheckpoint) ? gracefulWeightPolicy.expectedCheckpoint : '',
    } } : {}),
  };
}
