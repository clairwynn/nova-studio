import type { GpuTier } from '@stelaxis/plugin-sdk';
import type { ColabAcquireRequest } from './provisionerGuards.js';

export const conservativeVramMib: Readonly<Partial<Record<GpuTier, number>>> = Object.freeze({
  H100: 80_000, A100: 40_000, L4: 22_500, T4: 15_000, G4: 96_000,
});
const downgrade: Partial<Record<GpuTier, readonly GpuTier[]>> = {
  H100: ['A100', 'L4', 'T4'],
  A100: ['L4', 'T4'],
  L4: ['T4'],
};

export function allowedFallbacks(req: ColabAcquireRequest & { fallbackTiers?: readonly GpuTier[] }, minVramMib: number): GpuTier[] {
  const result: GpuTier[] = [];
  let current = req.hardware;
  for (const tier of req.fallbackTiers ?? []) {
    if (!downgrade[current]?.includes(tier) || (conservativeVramMib[tier] ?? 0) < minVramMib) continue;
    if (req.highMem && tier !== 'A100' && tier !== 'T4') continue;
    result.push(tier);
    current = tier;
  }
  return result;
}

export function capacityRetryMs(baseSec: number, attempt: number, random = Math.random): number {
  return Math.min(300_000, baseSec * 1000 * 2 ** Math.min(8, Math.max(0, attempt - 1)))
    * (1.2 + 0.1 * random());
}
