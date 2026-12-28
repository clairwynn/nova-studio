import type { FC } from 'react';
import { Badge, cn } from './components.js';

export interface VramBudgetSegment {
  label: string;
  gb: number;
  tone: 'accent' | 'neutral' | 'warning';
}

export interface VramBudgetBarProps {
  estimatedGb: number;
  capacityGb: number;
  segments?: VramBudgetSegment[];
  className?: string;
}

const TONE: Record<VramBudgetSegment['tone'], string> = {
  accent: 'var(--stelaxis-accent)',
  neutral: 'var(--stelaxis-border-strong)',
  warning: 'var(--stelaxis-amber)',
};
const pos = (v: number) => (v > 0 && isFinite(v) ? v : 0);
const fx = (v: number) => v.toFixed(1);

export const VramBudgetBar: FC<VramBudgetBarProps> = ({ estimatedGb, capacityGb, segments, className }) => {
  const inf = estimatedGb === 1 / 0, est = pos(estimatedGb), cap = pos(capacityGb);
  const over = !cap || inf || est > cap, warn = !over && est > cap * 0.85;
  let sum = 0, x = 0;
  const segs = (segments ?? []).filter((s) => pos(s.gb) > 0 && ((sum += s.gb), true));
  const denom = segs.length ? (over ? sum : Math.max(cap, sum)) : cap || 1;
  const bars: { gb: number; tone?: VramBudgetSegment['tone'] }[] = segs.length ? segs : over || est ? [{ gb: over ? denom : est }] : [];
  const max = cap || 100, diff = est - cap;

  return (
    <div className={cn('w-full min-w-0 space-y-1.5', className)}>
      <div className="flex items-center justify-between gap-2 text-xs font-medium">
        <span style={{ color: 'var(--stelaxis-text-secondary)' }}>预估显存</span>
        <span className="flex items-center gap-2 whitespace-nowrap tabular-nums">
          {`${inf ? '∞' : fx(est)} / ${fx(cap)} GB`}
          <Badge tone={over ? 'danger' : warn ? 'warning' : 'success'}>
            {!over ? (warn ? '接近上限' : '正常') : inf ? '超出上限' : diff > 0 ? `超出 ${diff < 0.05 ? '<0.1' : fx(diff)} GB` : '容量超限'}
          </Badge>
        </span>
      </div>
      <div role="meter" aria-label="预估显存" aria-valuemin={0} aria-valuemax={max} aria-valuenow={over ? max : est} className="h-2 rounded-full overflow-hidden">
        <svg viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden className="w-full h-full">
          <rect width={100} height={8} fill="var(--stelaxis-surface-active)" />
          {bars.map((s, i) => {
            const w = Math.min(100 - x, (s.gb / denom) * 100), cx = x;
            if (w <= 0) return null;
            x += w;
            return <rect key={i} x={cx} width={w} height={8} fill={over ? 'var(--stelaxis-red)' : warn ? TONE.warning : TONE[s.tone ?? 'accent']} />;
          })}
        </svg>
      </div>
      {segs.length > 0 && (
        <div className="flex flex-wrap gap-2 text-[11px] tabular-nums" style={{ color: 'var(--stelaxis-text-secondary)' }}>
          {segs.map((s, i) => (
            <span key={i} className="flex items-center gap-1.5 min-w-0">
              <span style={{ background: TONE[s.tone] }} className="w-2 h-2 rounded-full shrink-0" />
              <span className="truncate">{s.label}</span>
              {`${fx(s.gb)} GB`}
            </span>
          ))}
        </div>
      )}
    </div>
  );
};
