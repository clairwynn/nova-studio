import type { GpuTier } from '@stelaxis/plugin-sdk';
import { effectiveMinimum, meetsFallbackMinimum } from '../fallbackLimits.js';
import { isProtected, type Provider, type Form, type Hardware } from './state.js';
import { tierVram } from './VramBudgetBar.js';

export function currentProvider(form: Form, info?: Hardware) {
  const p = form.catalog.providers.find(item => item.id === form.sheet.settings.providerId);
  return p && info?.defaultMinVramMib !== undefined ? { ...p, defaultMinVramMib: info.defaultMinVramMib } : p;
}

/** Never insert a newly checked tier ahead of any previously selected fallback. */
export function canToggleFallback(tier: GpuTier, selected: readonly GpuTier[]) {
  const last = selected.at(-1);
  return !last || selected.includes(tier) || (tierVram[tier] ?? 0) < (tierVram[last] ?? 0);
}

/** A restored draft and a newly selected card must produce the same downgrade order. */
export function fallbackChoices(provider: Provider | undefined, hardware: GpuTier, minMib: number) {
  const cap = tierVram[hardware];
  if (!cap || isProtected(hardware) || !provider?.tiers?.includes(hardware)) return [];
  const bound = effectiveMinimum(hardware, minMib, false, provider.defaultMinVramMib);
  return provider.tiers.filter(t => !isProtected(t) && (tierVram[t] ?? 0) < cap &&
    meetsFallbackMinimum(t, tierVram[t] ?? 0, bound, provider.fallbackVramMib))
    .sort((a,b) => (tierVram[b] ?? 0) - (tierVram[a] ?? 0));
}
