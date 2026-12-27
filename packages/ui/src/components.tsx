import {
  useEffect,
  useRef,
  type ButtonHTMLAttributes,
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type FC,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
} from 'react';
import { FolderOpen } from 'lucide-react';

export const cn = (...classes: (string | false | null | undefined)[]): string => classes.filter(Boolean).join(' ');

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'ink' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md' | 'lg';
}

const BTN_SZ = {
  sm: 'h-7 px-2.5 text-xs rounded-lg gap-1.5',
  md: 'h-8 px-3.5 text-[13px] rounded-xl gap-1.5',
  lg: 'h-10 px-5 text-sm rounded-xl gap-2',
};

const FIELD_S: CSSProperties = {
  background: 'var(--nova-surface-elevated)',
  color: 'var(--nova-text)',
  borderColor: 'var(--nova-border)',
};

const BTN_V: Record<NonNullable<ButtonProps['variant']>, CSSProperties> = {
  primary: { background: 'var(--nova-primary-bg)', color: 'var(--nova-primary-fg)' },
  ink: { background: 'var(--nova-ink)', color: 'var(--nova-ink-fg)' },
  danger: { background: 'var(--nova-danger-bg)', color: 'var(--nova-danger-fg)' },
  ghost: { background: 'transparent', color: 'var(--nova-text-secondary)' },
  secondary: { ...FIELD_S, boxShadow: 'var(--nova-shadow-sm)' },
};

const DISABLED_BUTTON: CSSProperties = {
  background: 'var(--nova-surface-active)',
  color: 'var(--nova-text-muted)',
  borderColor: 'var(--nova-border)',
};

export const Button: FC<ButtonProps> = ({ variant = 'secondary', size = 'md', className, style, disabled, ...rest }) => (
  <button
    {...rest}
    disabled={disabled}
    style={{ ...(disabled ? DISABLED_BUTTON : BTN_V[variant]), ...style }}
    className={cn(
      'inline-flex items-center justify-center font-medium border border-transparent whitespace-nowrap shrink-0 transition select-none cursor-pointer enabled:hover:opacity-90 disabled:cursor-not-allowed',
      BTN_SZ[size],
      className,
    )}
  />
);

export const Card: FC<HTMLAttributes<HTMLDivElement> & { elevated?: boolean }> = ({ elevated, className, style, ...rest }) => (
  <div
    {...rest}
    style={{
      background: elevated ? 'var(--nova-surface-elevated)' : 'var(--nova-surface)',
      borderColor: 'var(--nova-border)',
      boxShadow: elevated ? 'var(--nova-shadow-sm)' : undefined,
      ...style,
    }}
    className={cn('rounded-2xl border transition', className)}
  />
);

const mkEl =
  <T extends 'div' | 'h3' | 'input' | 'textarea' | 'select'>(
    Tag: T,
    cls: string,
    base?: CSSProperties,
  ): FC<ComponentPropsWithoutRef<T>> =>
  ({ className, style, ...rest }) => {
    const El = Tag as 'div';
    return (
      <El
        {...(rest as ComponentPropsWithoutRef<'div'>)}
        style={base ? { ...base, ...style } : style}
        className={cn(cls, className)}
      />
    );
  };

export const CardHeader = mkEl('div', 'px-5 py-3.5 border-b flex items-center justify-between gap-3', {
  borderColor: 'var(--nova-border)',
});
export const CardTitle = mkEl('h3', 'text-sm font-semibold tracking-tight');
export const CardContent = mkEl('div', 'p-5');

const FIELD_CLS =
  'w-full px-3 rounded-xl border text-[13px] transition disabled:cursor-not-allowed disabled:opacity-75';
export const Input = mkEl('input', `${FIELD_CLS} h-9 placeholder:text-[color:var(--nova-text-muted)]`, FIELD_S);
export const Textarea = mkEl('textarea', `${FIELD_CLS} py-2 placeholder:text-[color:var(--nova-text-muted)]`, FIELD_S);
export const Select = mkEl('select', `${FIELD_CLS} h-9`, FIELD_S);

const DOT_C = { idle: 'var(--nova-text-muted)', active: 'var(--nova-green-signal)', warning: 'var(--nova-amber-signal)', error: 'var(--nova-red-signal)' };

export const StatusDot: FC<{ tone: keyof typeof DOT_C; pulse?: boolean; label?: string }> = ({ tone, pulse, label }) => (
  <span className="inline-flex items-center gap-1.5 text-xs font-medium">
    <span style={{ background: DOT_C[tone] }} className={cn('w-2 h-2 rounded-full shrink-0', pulse && 'animate-pulse')} />
    {label && <span style={{ color: 'var(--nova-text-secondary)' }}>{label}</span>}
  </span>
);

const BADGE_S: Record<string, CSSProperties> = {
  neutral: { background: 'var(--nova-surface-hover)', color: 'var(--nova-text-secondary)' },
  accent: { background: 'var(--nova-accent-soft)', color: 'var(--nova-accent)' },
  success: { background: 'var(--nova-green-soft)', color: 'var(--nova-green)' },
  warning: { background: 'var(--nova-amber-soft)', color: 'var(--nova-amber)' },
  danger: { background: 'var(--nova-red-soft)', color: 'var(--nova-red)' },
};

export const Badge: FC<{
  children: ReactNode;
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  className?: string;
}> = ({ children, tone = 'neutral', className }) => (
  <span style={BADGE_S[tone]} className={cn('inline-flex min-w-0 items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium [overflow-wrap:anywhere]', className)}>
    {children}
  </span>
);

export const Switch: FC<{ checked: boolean; onChange: (next: boolean) => void; disabled?: boolean; label?: string; ariaLabel?: string }> = ({
  checked,
  onChange,
  disabled,
  label,
  ariaLabel,
}) => (
  <button
    type="button"
    role="switch"
    aria-label={ariaLabel ?? label}
    aria-checked={checked}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className="inline-flex items-center gap-2 shrink-0 cursor-pointer disabled:cursor-not-allowed select-none"
  >
    <span
      style={{ background: disabled ? 'var(--nova-surface-active)' : checked ? 'var(--nova-primary-bg)' : 'var(--nova-control-track)' }}
      className="inline-flex h-5 w-9 items-center rounded-full p-0.5 transition"
    >
      <span
        style={{ background: disabled ? 'var(--nova-control-track)' : checked ? 'var(--nova-primary-fg)' : 'var(--nova-control-knob)' }}
        className={cn('w-4 h-4 rounded-full shadow transition', checked && 'translate-x-4')}
      />
    </span>
    {label && <span className="text-[13px]" style={disabled ? { color: 'var(--nova-text-muted)' } : undefined}>{label}</span>}
  </button>
);

export const SegmentedControl: FC<{
  options: { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
  className?: string;
}> = ({ options, value, onChange, className }) => (
  <div style={{ background: 'var(--nova-surface-hover)', borderColor: 'var(--nova-border)' }} className={cn('inline-flex items-center p-0.5 border rounded-xl gap-0.5', className)}>
    {options.map((o) => (
      <button
        key={o.value}
        type="button"
        onClick={() => onChange(o.value)}
        style={
          o.value === value
            ? { background: 'var(--nova-surface-elevated)', color: 'var(--nova-text)', boxShadow: 'var(--nova-shadow-sm)' }
            : { color: 'var(--nova-text-secondary)' }
        }
        className="px-3 py-1 rounded-lg text-xs font-medium transition cursor-pointer select-none"
      >
        {o.label}
      </button>
    ))}
  </div>
);

export const Tabs = SegmentedControl;

export const ProgressBar: FC<{ value: number; max?: number; className?: string }> = ({ value, max = 100, className }) => (
  <div style={{ background: 'var(--nova-surface-active)' }} className={cn('w-full h-1.5 rounded-full overflow-hidden', className)}>
    <div style={{ width: `${max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0}%`, background: 'var(--nova-accent)' }} className="h-full rounded-full transition" />
  </div>
);

export const MetricCard: FC<{ label: string; value: string | number; hint?: string; dot?: keyof typeof DOT_C }> = ({
  label,
  value,
  hint,
  dot,
}) => (
  <Card elevated className="p-4">
    <div className="flex items-center justify-between mb-1.5">
      <span className="text-xs font-medium" style={{ color: 'var(--nova-text-secondary)' }}>{label}</span>
      {dot && <StatusDot tone={dot} pulse={dot === 'active'} />}
    </div>
    <div className="text-2xl font-semibold tracking-tight tabular-nums">{value}</div>
    {hint && <div className="mt-1 text-xs [overflow-wrap:anywhere]" style={{ color: 'var(--nova-text-muted)' }}>{hint}</div>}
  </Card>
);

export { hasActiveOverlay, hasLockedOverlay, InspectorDrawer, isTopOverlay, Modal, renderOverlayPortal, useOverlayLayer } from './overlays.js';
export type { ModalProps, OverlayLayerOptions } from './overlays.js';

export const EmptyState: FC<{ title: string; description?: string; action?: ReactNode }> = ({ title, description, action }) => (
  <div className="py-12 px-6 text-center flex flex-col items-center justify-center min-w-0">
    <div className="text-sm font-semibold">{title}</div>
    {description && (
      <p data-nova-empty-description="" title={description} className="mt-1.5 w-full max-w-md text-xs [overflow-wrap:anywhere]" style={{ color: 'var(--nova-text-secondary)' }}>
        {description}
      </p>
    )}
    {action && <div className="mt-4">{action}</div>}
  </div>
);

export const Skeleton: FC<{ lines?: number; label?: string; className?: string }> = ({
  lines = 3, label = '加载中', className,
}) => (
  <div role="status" className={cn('min-w-0 space-y-2', className)}>
    <span className="sr-only">{label}</span>
    {Array.from({ length: lines }, (_, index) => (
      <div key={index} aria-hidden="true" className={cn('nova-skeleton h-9 rounded-xl', index === lines - 1 && 'w-3/4')} />
    ))}
  </div>
);

export const ErrorState: FC<{ title?: string; description: string; onRetry: () => void }> = ({
  title = '加载失败', description, onRetry,
}) => (
  <div role="alert">
    <EmptyState title={title} description={description} action={<Button type="button" onClick={onRetry}>重试</Button>} />
  </div>
);

export const TerminalLog: FC<{
  lines: { seq?: number; level?: string; message: string; createdAt?: number }[];
  maxHeightClass?: string;
}> = ({ lines, maxHeightClass = 'max-h-[360px]' }) => {
  const ref = useRef<HTMLDivElement>(null);
  const pin = useRef(true);
  useEffect(() => {
    const el = ref.current;
    if (el && pin.current) el.scrollTop = el.scrollHeight;
  }, [lines.length, lines.at(-1)?.seq]);

  return (
    <div
      ref={ref}
      onScroll={(e) => {
        const o = e.currentTarget;
        pin.current = o.scrollHeight - o.scrollTop - o.clientHeight <= 40;
      }}
      style={{ background: 'var(--nova-terminal-bg)', color: 'var(--nova-terminal-fg)', borderColor: 'var(--nova-border)' }}
      className={cn('rounded-xl border p-3.5 font-mono text-xs leading-relaxed overflow-y-auto space-y-0.5', maxHeightClass)}
    >
      {lines.length ? (
        lines.map((l, i) => (
          <div key={l.seq ?? i} className={cn('whitespace-pre-wrap break-all', l.level === 'error' && 'text-red-400', l.level === 'warn' && 'text-amber-300')}>
            {l.message}
          </div>
        ))
      ) : (
        <div>暂无日志输出...</div>
      )}
    </div>
  );
};

export const PathPickerInput: FC<{
  value: string;
  placeholder?: string;
  onChange: (val: string) => void;
  onPick?: () => Promise<string | null>;
  inputProps?: InputHTMLAttributes<HTMLInputElement>;
}> = ({ value, placeholder, onChange, onPick, inputProps }) => (
  <div className="flex items-center gap-2 min-w-0">
    <Input {...inputProps} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} className="font-mono min-w-0" />
    {onPick && (
      <Button type="button" onClick={() => void onPick().then((p) => p && onChange(p))}>
        <FolderOpen className="w-4 h-4" />
        浏览
      </Button>
    )}
  </div>
);
