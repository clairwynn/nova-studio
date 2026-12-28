export const LEGACY_PREFIX = 'legacy:';

export function isLegacyRunId(id: string): boolean {
  return typeof id === 'string' && id.startsWith(LEGACY_PREFIX);
}

export function legacyRowId(id: string): number | null {
  if (!isLegacyRunId(id)) return null;
  const suffix = id.slice(LEGACY_PREFIX.length);
  const parsed = Number(suffix);
  return Number.isSafeInteger(parsed) && parsed > 0 && String(parsed) === suffix ? parsed : null;
}

export class LegacyRunReadOnlyError extends Error {
  readonly code = 'LEGACY_RUN_READ_ONLY';
  readonly statusCode = 409;
  constructor() {
    super('旧版引擎已退役');
  }
}

export function assertLiveRun(id: string, legacyReadOnly?: boolean): void {
  if (legacyReadOnly || isLegacyRunId(id)) throw new LegacyRunReadOnlyError();
}
