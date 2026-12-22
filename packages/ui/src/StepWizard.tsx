import { useRef } from 'react';
import { cn } from './components.js';

export type StepWizardStatus = 'pending' | 'active' | 'completed' | 'warning' | 'error';

export interface StepWizardItem {
  id: string;
  label: string;
  status?: StepWizardStatus;
  badge?: string;
  disabled?: boolean;
}

export interface StepWizardProps {
  steps: StepWizardItem[];
  activeStep: number;
  onStepChange?: (index: number, step: StepWizardItem) => void;
  allowJumpForward?: boolean;
  className?: string;
}

const META: Record<StepWizardStatus, [string, string, string, string]> = {
  pending: ['待开始', 'var(--nova-text-secondary)', 'var(--nova-surface-hover)', ''],
  active: ['进行中', 'var(--nova-accent)', 'var(--nova-accent-soft)', ''],
  completed: ['已完成', 'var(--nova-green)', 'rgba(52,199,89,.14)', 'M3 8l3 3 7-7'],
  warning: ['有警告', 'var(--nova-amber)', 'rgba(255,149,0,.14)', 'M8 2 14 13H2ZM8 6v3m0 2v.1'],
  error: ['有错误', 'var(--nova-red)', 'rgba(255,59,48,.14)', 'M5 5l6 6m0-6-6 6'],
};

export function StepWizard({ steps, activeStep, onStepChange, allowJumpForward, className }: StepWizardProps) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  if (!steps.length) return null;

  const curIdx = Math.max(0, Math.min(steps.length - 1, Math.trunc(activeStep) || 0));
  const ids: number[] = [];
  const statuses = steps.map((s, i) => {
    const st: StepWizardStatus = s.status ?? (i < curIdx ? 'completed' : i === curIdx ? 'active' : 'pending');
    if (onStepChange && !s.disabled && i !== curIdx && (i < curIdx || st === 'completed' || allowJumpForward)) ids.push(i);
    return st;
  });

  return (
    <nav aria-label="步骤向导" className={cn('min-w-0', className)}>
      <ol style={{ background: 'var(--nova-surface)', borderColor: 'var(--nova-border)' }} className="flex items-center gap-1 min-w-0 rounded-2xl border p-1 tabular-nums">
        {steps.map((step, i) => {
          const cur = i === curIdx, status = statuses[i]!, canNav = ids.includes(i);
          const [sr, fg, bg, d] = META[status], tone = { background: bg, color: fg };
          const prev = statuses[i - 1];

          return (
            <li key={step.id} className="flex items-center gap-1 flex-1 min-w-0">
              {prev && <span aria-hidden style={{ background: META[prev][1], height: 1 }} className="w-3 shrink-0 opacity-40" />}
              <button
                ref={(el) => { refs.current[i] = el; }}
                type="button"
                aria-current={cur ? 'step' : undefined}
                disabled={!canNav}
                onClick={() => canNav && onStepChange?.(i, step)}
                onKeyDown={(e) => {
                  const l = ids.length, p = ids.indexOf(i), k = e.key;
                  const t = ids[k === 'Home' ? 0 : k === 'End' ? l - 1 : p < 0 ? -1 : k === 'ArrowRight' ? (p + 1) % l : k === 'ArrowLeft' ? (p + l - 1) % l : -1];
                  if (t != null && t !== i) { e.preventDefault(); refs.current[t]?.focus(); }
                }}
                style={cur ? { background: 'var(--nova-surface-elevated)', borderColor: 'var(--nova-border-strong)', boxShadow: 'var(--nova-shadow-sm)' } : { borderColor: 'transparent' }}
                className={cn(
                  'flex items-center gap-2 w-full min-w-0 rounded-xl border px-2.5 py-2 text-left transition outline-none focus:ring-2',
                  canNav && 'cursor-pointer hover:opacity-90',
                  !cur && (step.disabled || status === 'pending') && 'opacity-50',
                )}
              >
                <span style={status === 'active' ? { background: fg, color: '#fff' } : tone} className="inline-flex items-center justify-center h-5 w-5 shrink-0 rounded-full text-[11px] font-semibold">
                  {d ? <svg width={12} height={12} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden><path d={d} /></svg> : i + 1}
                </span>
                <span title={step.label} style={status === 'pending' && !cur ? { color: fg } : undefined} className={cn('min-w-0 flex-1 truncate text-[13px]', cur ? 'font-semibold' : 'font-medium')}>
                  {step.label}
                </span>
                <span className="sr-only">{`（${cur ? '当前步骤，' : ''}${sr}）`}</span>
                {step.badge && <span style={tone} className="px-2 py-0.5 rounded-full text-[11px] font-medium truncate">{step.badge}</span>}
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
