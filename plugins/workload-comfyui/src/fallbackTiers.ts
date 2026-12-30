import { VALID_GPU_TIERS, type GpuTier } from '@stelaxis/plugin-sdk';

const GPU_TIER_SET: ReadonlySet<string> = new Set(VALID_GPU_TIERS);

const CONSERVATIVE_VRAM_MIB: Partial<Record<GpuTier, number>> = {
  H100: 80_000, A100: 40_000, L4: 22_500, T4: 15_000, G4: 96_000,
};

const DOWNGRADE_TIERS: Partial<Record<GpuTier, readonly GpuTier[]>> = {
  H100: ['A100', 'L4', 'T4'],
  A100: ['L4', 'T4'],
  L4: ['T4'],
};

export function eligibleComfyFallbacks(hardware: GpuTier, minVramMib = 0): GpuTier[] {
  return (DOWNGRADE_TIERS[hardware] ?? []).filter((tier) => (CONSERVATIVE_VRAM_MIB[tier] ?? 0) >= minVramMib);
}

export function normalizeComfyFallbacks(
  hardware: GpuTier,
  fallbackTiers: readonly GpuTier[] | undefined,
  minVramMib = 0,
): GpuTier[] {
  const result: GpuTier[] = [];
  let current = hardware;
  for (const tier of fallbackTiers ?? []) {
    if (!DOWNGRADE_TIERS[current]?.includes(tier)) continue;
    if ((CONSERVATIVE_VRAM_MIB[tier] ?? 0) < minVramMib) continue;
    result.push(tier);
    current = tier;
  }
  return result;
}

export function isStrictDowngradeChain(
  hardware: GpuTier,
  fallbackTiers: readonly GpuTier[],
  minVramMib = 0,
): boolean {
  const normalized = normalizeComfyFallbacks(hardware, fallbackTiers, minVramMib);
  return normalized.length === fallbackTiers.length && normalized.every((tier, idx) => tier === fallbackTiers[idx]);
}

export function parseComfyFallbackTiers(
  raw: unknown,
  hardware: unknown,
  minVramMib: number | undefined,
  issues: { path: (string | number)[]; message: string }[],
): GpuTier[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 4) {
    issues.push({ path: ['fallbackTiers'], message: 'fallbackTiers 须为不超过 4 项的显卡档位数组' });
    return undefined;
  }
  const tiers: GpuTier[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== 'string' || !GPU_TIER_SET.has(item)) {
      issues.push({ path: ['fallbackTiers', i], message: `不支持的备选显卡档位：${String(item)}` });
    } else {
      tiers.push(item as GpuTier);
    }
  }
  if (tiers.length !== raw.length || tiers.length === 0) return undefined;
  if (typeof hardware === 'string' && GPU_TIER_SET.has(hardware) && !isStrictDowngradeChain(hardware as GpuTier, tiers, minVramMib ?? 0)) {
    issues.push({ path: ['fallbackTiers'], message: '备选档位仅允许严格降档且满足最小显存，不支持升档或 G4' });
    return undefined;
  }
  return tiers;
}
