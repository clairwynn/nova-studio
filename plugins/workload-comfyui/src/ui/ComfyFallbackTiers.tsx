import React from 'react';
import type { GpuTier } from '@stelaxis/plugin-sdk';
import { eligibleComfyFallbacks, normalizeComfyFallbacks } from '../fallbackTiers.js';

export interface ComfyFallbackTiersProps {
  hardware: GpuTier;
  selected: readonly GpuTier[];
  minVramMib?: number;
  disabled?: boolean;
  onChange: (next: GpuTier[]) => void;
}

export const ComfyFallbackTiers: React.FC<ComfyFallbackTiersProps> = ({
  hardware, selected, minVramMib = 0, disabled = false, onChange,
}) => {
  const eligible = eligibleComfyFallbacks(hardware, minVramMib);
  if (disabled || eligible.length === 0) return null;
  const active = normalizeComfyFallbacks(hardware, selected, minVramMib);

  const toggle = (tier: GpuTier, checked: boolean) => {
    const next = new Set(active);
    if (checked) next.add(tier);
    else next.delete(tier);
    onChange(eligible.filter((item) => next.has(item)));
  };

  return (
    <fieldset className="space-y-1.5" data-testid="comfy-fallback-tiers">
      <legend className="text-xs font-medium">容量不足时的备选档位</legend>
      <p className="text-[11px]" style={{ color: 'var(--stelaxis-text-muted)' }}>
        按勾选顺序仅向低档位回退，不升档且不切入 G4。
        {active.length > 0 ? ` ${[hardware, ...active].join(' → ')}` : ''}
      </p>
      <div className="flex flex-wrap gap-3">
        {eligible.map((tier) => (
          <label key={tier} className="flex items-center gap-1.5 text-xs">
            <input
              type="checkbox"
              checked={active.includes(tier)}
              onChange={(event) => toggle(tier, event.target.checked)}
            />
            {tier}
          </label>
        ))}
      </div>
    </fieldset>
  );
};
