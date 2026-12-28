import { isExplicitNonG4Hardware } from './allocErrorClassify.js';

const G4_TIER_RE = /(?:^|[^A-Z0-9])G4(?:$|[^A-Z0-9])|RTX[\s_-]*PRO[\s_-]*6000/i;

export function isG4Tier(hardware?: string, accelerator?: string): boolean {
  return [hardware, accelerator].some((value) => typeof value === 'string' && G4_TIER_RE.test(value));
}

export function protectsSession(session: {
  hardware?: string; gpuName?: string; reused?: boolean; unmanaged?: boolean;
}): boolean {
  return Boolean(session.unmanaged || session.reused) || isG4Tier(session.hardware, session.gpuName)
    || !isExplicitNonG4Hardware(session.hardware, session.gpuName);
}
