import { useEffect, useMemo, useRef, useState, type FC } from 'react';
import { cn } from './components.js';

export interface MetricSparklinePoint {
  x: number;
  y: number;
}

export interface MetricSparklineProps {
  points: MetricSparklinePoint[];
  height?: number;
  accentColor?: string;
  valueFormatter?: (y: number) => string;
  emptyText?: string;
  className?: string;
}

const pos = (v: number) => v > 0 && isFinite(v);
const fmt = (y: number) => `${+y.toPrecision(4)}`;

export const MetricSparkline: FC<MetricSparklineProps> = ({
  points,
  height = 64,
  accentColor = 'var(--stelaxis-accent)',
  valueFormatter = fmt,
  emptyText = '暂无数据',
  className,
}) => {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(240);
  const [idx, setIdx] = useState<number | null>(null);
  const h = pos(height) ? height : 64;
  const ok = useMemo(() => points.filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y))
    .sort((a, b) => a.x - b.x), [points]);
  const n = ok.length;
  const last = n - 1;
  const { pts, d, py, by, mid, hy } = useMemo(() => {
    let low = Infinity, high = -Infinity;
    for (const point of ok) {
      low = Math.min(low, point.y);
      high = Math.max(high, point.y);
    }
    const py = 9, by = h - py, mid = h / 2;
    const x0 = ok[0]?.x ?? 0;
    const rx = (ok.at(-1)?.x ?? x0) - x0;
    const ry = high - low, hx = pos(rx), hy = pos(ry);
    const pts: [number, number][] = ok.map((p, i) => [
      (8 + (hx ? (p.x - x0) / rx : last ? i / last : 0.5) * (w - 16)) | 0,
      (hy ? py + (1 - (p.y - low) / ry) * (by - py) : mid) | 0,
    ]);
    const d = pts.length > 1 ? 'M ' + pts.map(c => c.join(' ')).join(' L ') : '';
    return { pts, d, py, by, mid, hy };
  }, [ok, last, w, h]);

  useEffect(() => {
    const RO = globalThis.ResizeObserver, el = n ? ref.current : null;
    if (!el || !RO) return;
    const o = new RO(([e]) => { const x = e!.contentRect.width | 0; if (x >= 16) setW(x); });
    o.observe(el);
    return () => o.disconnect();
  }, [n > 0]);

  const act = idx !== null && idx <= last ? idx : null;
  const di = act ?? last, dc = pts[di], hi = n === 1 || act !== null;
  const val = n ? valueFormatter(ok[di]!.y) : '', base = hy ? by : mid;

  return (
    <div
      ref={ref}
      role="img"
      tabIndex={n ? 0 : undefined}
      aria-label={n ? `共 ${n} 点，${act !== null ? `第 ${di + 1} 点` : '最新值'} ${val}` : emptyText}
      onMouseMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        if (n && r.width) {
          const tx = ((e.clientX - r.left) / r.width) * w;
          let left = 0, right = last;
          while (left < right) {
            const middle = (left + right) >>> 1;
            if (pts[middle]![0] < tx) left = middle + 1;
            else right = middle;
          }
          const closest = left && tx - pts[left - 1]![0] <= pts[left]![0] - tx ? left - 1 : left;
          setIdx(closest);
        }
      }}
      onMouseLeave={(e) => { if (e.currentTarget !== document.activeElement) setIdx(null); }}
      onFocus={() => n && setIdx(di)}
      onBlur={() => setIdx(null)}
      onKeyDown={(e) => {
        const k = e.key, m = !n ? -2 : k === 'Home' ? 0 : k === 'End' ? last : k === 'ArrowRight' ? di + 1 : k === 'ArrowLeft' ? di - 1 : -2;
        if (m > -2) { e.preventDefault(); setIdx(Math.max(0, Math.min(last, m))); }
      }}
      style={{ height: h, background: 'var(--stelaxis-surface)', borderColor: 'var(--stelaxis-border)', color: n ? undefined : 'var(--stelaxis-text-muted)' }}
      className={cn('relative w-full rounded-xl border overflow-hidden select-none', !n && 'flex items-center justify-center text-[11px]', className)}
    >
      {!n ? emptyText : (
        <>
          <svg viewBox={`0 0 ${w} ${h}`} aria-hidden className="w-full h-full">
            <line x1={8} y1={base} x2={w - 8} y2={base} stroke={hy ? 'var(--stelaxis-border)' : 'var(--stelaxis-border-strong)'} strokeDasharray={hy ? undefined : '3 3'} />
            {d && <path d={d} fill="none" stroke={accentColor} strokeWidth={1.5} />}
            {act !== null && n > 1 && <line x1={dc![0]} y1={py} x2={dc![0]} y2={by} stroke="var(--stelaxis-border-strong)" strokeDasharray="3 3" />}
            {hi && <circle cx={dc![0]} cy={dc![1]} r={6} fill={accentColor} fillOpacity={0.18} />}
            <circle cx={dc![0]} cy={dc![1]} r={hi ? 3.5 : 2.5} fill={accentColor} stroke="var(--stelaxis-surface)" strokeWidth={hi ? 1.5 : 0} />
          </svg>
          <span
            style={{ background: 'var(--stelaxis-surface-elevated)', color: hi ? 'var(--stelaxis-text)' : 'var(--stelaxis-text-secondary)', borderColor: act !== null ? 'var(--stelaxis-border-strong)' : 'var(--stelaxis-border)' }}
            className="pointer-events-none absolute right-1 top-1 px-1.5 py-0.5 rounded border text-[11px] tabular-nums"
          >
            {val}
          </span>
        </>
      )}
    </div>
  );
};
