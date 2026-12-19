import React from 'react';
import { X, FolderOpen } from 'lucide-react';

export function cn(...classes: (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(' ');
}

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'ink' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md' | 'lg';
}

export const Button: React.FC<ButtonProps> = ({
  variant = 'secondary',
  size = 'md',
  className,
  style,
  children,
  ...rest
}) => {
  const sizeCls =
    size === 'sm'
      ? 'h-7 px-2.5 text-xs rounded-lg gap-1.5'
      : size === 'lg'
        ? 'h-10 px-5 text-sm rounded-xl gap-2'
        : 'h-8 px-3.5 text-[13px] rounded-[10px] gap-1.5';

  const variantStyle: React.CSSProperties =
    variant === 'primary'
      ? { background: 'var(--nova-accent)', color: '#ffffff', border: '1px solid transparent' }
      : variant === 'ink'
        ? { background: 'var(--nova-ink)', color: 'var(--nova-ink-fg)', border: '1px solid transparent' }
        : variant === 'danger'
          ? { background: 'var(--nova-red)', color: '#ffffff', border: '1px solid transparent' }
          : variant === 'ghost'
            ? { background: 'transparent', color: 'var(--nova-text-secondary)', border: '1px solid transparent' }
            : {
                background: 'var(--nova-surface-elevated)',
                color: 'var(--nova-text)',
                border: '1px solid var(--nova-border)',
                boxShadow: 'var(--nova-shadow-sm)',
              };

  return (
    <button
      {...rest}
      style={{ ...variantStyle, ...style }}
      className={cn(
        'inline-flex items-center justify-center font-medium transition-all duration-150 select-none cursor-pointer',
        'hover:opacity-90 active:scale-[0.985] disabled:opacity-40 disabled:pointer-events-none',
        sizeCls,
        className,
      )}
    >
      {children}
    </button>
  );
};

export const Card: React.FC<React.HTMLAttributes<HTMLDivElement> & { elevated?: boolean }> = ({
  elevated = false,
  className,
  style,
  children,
  ...rest
}) => (
  <div
    {...rest}
    style={{
      background: elevated ? 'var(--nova-surface-elevated)' : 'var(--nova-surface)',
      border: '1px solid var(--nova-border)',
      boxShadow: elevated ? 'var(--nova-shadow-sm)' : undefined,
      ...style,
    }}
    className={cn('rounded-2xl transition-colors', className)}
  >
    {children}
  </div>
);

export const CardHeader: React.FC<React.HTMLAttributes<HTMLDivElement>> = ({ className, ...rest }) => (
  <div
    {...rest}
    style={{ borderBottom: '1px solid var(--nova-border)', ...rest.style }}
    className={cn('px-5 py-3.5 flex items-center justify-between gap-3', className)}
  />
);

export const CardTitle: React.FC<React.HTMLAttributes<HTMLHeadingElement>> = ({ className, ...rest }) => (
  <h3 {...rest} className={cn('text-[14px] font-semibold tracking-tight', className)} />
);

export const CardContent: React.FC<React.HTMLAttributes<HTMLDivElement>> = ({ className, ...rest }) => (
  <div {...rest} className={cn('p-5', className)} />
);

export const StatusDot: React.FC<{
  tone: 'idle' | 'active' | 'warning' | 'error';
  pulse?: boolean;
  label?: string;
}> = ({ tone, pulse, label }) => {
  const color =
    tone === 'active'
      ? 'var(--nova-green)'
      : tone === 'warning'
        ? 'var(--nova-amber)'
        : tone === 'error'
          ? 'var(--nova-red)'
          : 'var(--nova-text-muted)';
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium">
      <span
        style={{ background: color }}
        className={cn('w-2 h-2 rounded-full inline-block flex-shrink-0', pulse && 'animate-pulse')}
      />
      {label ? <span style={{ color: 'var(--nova-text-secondary)' }}>{label}</span> : null}
    </span>
  );
};

export const Badge: React.FC<{
  children: React.ReactNode;
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  className?: string;
}> = ({ children, tone = 'neutral', className }) => {
  const map: Record<string, React.CSSProperties> = {
    neutral: { background: 'var(--nova-surface-hover)', color: 'var(--nova-text-secondary)' },
    accent: { background: 'var(--nova-accent-soft)', color: 'var(--nova-accent)' },
    success: { background: 'rgba(52,199,89,0.13)', color: 'var(--nova-green)' },
    warning: { background: 'rgba(255,149,0,0.14)', color: 'var(--nova-amber)' },
    danger: { background: 'rgba(255,59,48,0.14)', color: 'var(--nova-red)' },
  };
  return (
    <span
      style={map[tone]}
      className={cn('inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium', className)}
    >
      {children}
    </span>
  );
};

export const Input: React.FC<React.InputHTMLAttributes<HTMLInputElement>> = ({ className, style, ...rest }) => (
  <input
    {...rest}
    style={{
      background: 'var(--nova-surface-elevated)',
      color: 'var(--nova-text)',
      border: '1px solid var(--nova-border)',
      ...style,
    }}
    className={cn(
      'w-full h-9 px-3 rounded-[10px] text-[13px] outline-none transition-shadow',
      'focus:ring-2 focus:ring-[#007aff]/25 focus:border-[#007aff]',
      'placeholder:text-[color:var(--nova-text-muted)] disabled:opacity-50',
      className,
    )}
  />
);

export const Textarea: React.FC<React.TextareaHTMLAttributes<HTMLTextAreaElement>> = ({
  className,
  style,
  ...rest
}) => (
  <textarea
    {...rest}
    style={{
      background: 'var(--nova-surface-elevated)',
      color: 'var(--nova-text)',
      border: '1px solid var(--nova-border)',
      ...style,
    }}
    className={cn(
      'w-full px-3 py-2 rounded-[10px] text-[13px] outline-none transition-shadow',
      'focus:ring-2 focus:ring-[#007aff]/25 focus:border-[#007aff]',
      'placeholder:text-[color:var(--nova-text-muted)] disabled:opacity-50',
      className,
    )}
  />
);

export const Select: React.FC<React.SelectHTMLAttributes<HTMLSelectElement>> = ({
  className,
  style,
  children,
  ...rest
}) => (
  <select
    {...rest}
    style={{
      background: 'var(--nova-surface-elevated)',
      color: 'var(--nova-text)',
      border: '1px solid var(--nova-border)',
      ...style,
    }}
    className={cn(
      'w-full h-9 px-3 rounded-[10px] text-[13px] outline-none transition-shadow',
      'focus:ring-2 focus:ring-[#007aff]/25 focus:border-[#007aff] disabled:opacity-50',
      className,
    )}
  >
    {children}
  </select>
);

export const Switch: React.FC<{
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label?: string;
}> = ({ checked, onChange, disabled, label }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className="inline-flex items-center gap-2.5 cursor-pointer disabled:opacity-40 select-none"
  >
    <span
      style={{
        background: checked ? 'var(--nova-accent)' : 'var(--nova-border-strong)',
      }}
      className="relative inline-flex h-[22px] w-[38px] items-center rounded-full transition-colors duration-150"
    >
      <span
        className={cn(
          'inline-block h-[18px] w-[18px] rounded-full bg-white shadow transition-transform duration-150',
          checked ? 'translate-x-[18px]' : 'translate-x-[2px]',
        )}
      />
    </span>
    {label ? <span className="text-[13px]">{label}</span> : null}
  </button>
);

export const SegmentedControl: React.FC<{
  options: { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
  className?: string;
}> = ({ options, value, onChange, className }) => (
  <div
    style={{ background: 'var(--nova-surface-hover)', border: '1px solid var(--nova-border)' }}
    className={cn('inline-flex items-center p-0.5 rounded-[10px] gap-0.5', className)}
  >
    {options.map((opt) => {
      const active = opt.value === value;
      return (
        <button
          key={opt.value}
          type="button"
          onClick={() => onChange(opt.value)}
          style={
            active
              ? {
                  background: 'var(--nova-surface-elevated)',
                  color: 'var(--nova-text)',
                  boxShadow: 'var(--nova-shadow-sm)',
                }
              : { color: 'var(--nova-text-secondary)' }
          }
          className="px-3 py-1 rounded-[8px] text-xs font-medium transition-all cursor-pointer select-none"
        >
          {opt.label}
        </button>
      );
    })}
  </div>
);

export const Tabs = SegmentedControl;

export const ProgressBar: React.FC<{ value: number; max?: number; className?: string }> = ({
  value,
  max = 100,
  className,
}) => {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  return (
    <div
      style={{ background: 'var(--nova-surface-active)' }}
      className={cn('w-full h-1.5 rounded-full overflow-hidden', className)}
    >
      <div
        style={{ width: `${pct}%`, background: 'var(--nova-accent)' }}
        className="h-full rounded-full transition-all duration-300"
      />
    </div>
  );
};

export const MetricCard: React.FC<{
  label: string;
  value: string | number;
  hint?: string;
  dot?: 'idle' | 'active' | 'warning' | 'error';
}> = ({ label, value, hint, dot }) => (
  <Card elevated className="p-4">
    <div className="flex items-center justify-between mb-1.5">
      <span className="text-xs font-medium" style={{ color: 'var(--nova-text-secondary)' }}>
        {label}
      </span>
      {dot ? <StatusDot tone={dot} pulse={dot === 'active'} /> : null}
    </div>
    <div className="text-2xl font-semibold tracking-tight tabular-nums">{value}</div>
    {hint ? (
      <div className="text-[11px] mt-1 truncate" style={{ color: 'var(--nova-text-muted)' }}>
        {hint}
      </div>
    ) : null}
  </Card>
);

export const InspectorDrawer: React.FC<{
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: React.ReactNode;
}> = ({ open, title, subtitle, onClose, children }) => {
  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-50 flex justify-end bg-black/20 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        style={{
          background: 'var(--nova-surface-elevated)',
          borderLeft: '1px solid var(--nova-border)',
          boxShadow: 'var(--nova-shadow-md)',
        }}
        className="w-full max-w-[380px] h-full flex flex-col"
      >
        <div
          style={{ borderBottom: '1px solid var(--nova-border)' }}
          className="px-5 py-4 flex items-center justify-between"
        >
          <div>
            <div className="text-[14px] font-semibold">{title}</div>
            {subtitle ? (
              <div className="text-xs mt-0.5" style={{ color: 'var(--nova-text-secondary)' }}>
                {subtitle}
              </div>
            ) : null}
          </div>
          <Button variant="ghost" size="sm" onClick={onClose} aria-label="关闭检查器">
            <X className="w-4 h-4" />
          </Button>
        </div>
        <div className="flex-1 overflow-y-auto p-5 space-y-4">{children}</div>
      </aside>
    </div>
  );
};

export const Modal: React.FC<{
  open: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  maxWidthClass?: string;
}> = ({ open, title, onClose, children, maxWidthClass = 'max-w-lg' }) => {
  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/25 backdrop-blur-[3px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          background: 'var(--nova-surface-elevated)',
          border: '1px solid var(--nova-border)',
          boxShadow: 'var(--nova-shadow-md)',
        }}
        className={cn('w-full max-h-[90vh] flex flex-col rounded-2xl overflow-hidden', maxWidthClass)}
      >
        <div
          style={{ borderBottom: '1px solid var(--nova-border)' }}
          className="px-5 py-3.5 flex items-center justify-between flex-shrink-0"
        >
          <h3 className="text-[15px] font-semibold">{title}</h3>
          <Button variant="ghost" size="sm" onClick={onClose} aria-label="关闭弹窗">
            <X className="w-4 h-4" />
          </Button>
        </div>
        <div className="p-5 overflow-y-auto flex-1">{children}</div>
      </div>
    </div>
  );
};

export const EmptyState: React.FC<{
  title: string;
  description?: string;
  action?: React.ReactNode;
}> = ({ title, description, action }) => (
  <div className="py-12 px-6 text-center flex flex-col items-center justify-center">
    <div className="text-[14px] font-semibold">{title}</div>
    {description ? (
      <p className="text-xs mt-1.5 max-w-sm" style={{ color: 'var(--nova-text-secondary)' }}>
        {description}
      </p>
    ) : null}
    {action ? <div className="mt-4">{action}</div> : null}
  </div>
);

export const TerminalLog: React.FC<{
  lines: { seq?: number; level?: string; message: string; createdAt?: number }[];
  maxHeightClass?: string;
}> = ({ lines, maxHeightClass = 'max-h-[360px]' }) => {
  const ref = React.useRef<HTMLDivElement>(null);
  const pinnedToBottomRef = React.useRef(true);
  const lastSeq = lines[lines.length - 1]?.seq;

  const handleScroll = () => {
    const el = ref.current;
    if (!el) return;
    pinnedToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 40;
  };

  React.useEffect(() => {
    const el = ref.current;
    if (el && pinnedToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [lines.length, lastSeq]);

  return (
    <div
      ref={ref}
      onScroll={handleScroll}
      style={{
        background: 'var(--nova-terminal-bg)',
        color: 'var(--nova-terminal-fg)',
        border: '1px solid var(--nova-border)',
      }}
      className={cn(
        'rounded-xl p-3.5 font-mono text-[12px] leading-relaxed overflow-y-auto space-y-0.5',
        maxHeightClass,
      )}
    >
      {lines.length === 0 ? (
        <div className="opacity-50">暂无日志输出...</div>
      ) : (
        lines.map((line, i) => (
          <div
            key={line.seq ?? i}
            className={cn(
              'whitespace-pre-wrap break-all',
              line.level === 'error' && 'text-red-400',
              line.level === 'warn' && 'text-amber-300',
            )}
          >
            {line.message}
          </div>
        ))
      )}
    </div>
  );
};

export const PathPickerInput: React.FC<{
  value: string;
  placeholder?: string;
  onChange: (val: string) => void;
  onPick?: () => Promise<string | null>;
}> = ({ value, placeholder, onChange, onPick }) => (
  <div className="flex items-center gap-2">
    <Input value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} className="font-mono" />
    {onPick ? (
      <Button
        type="button"
        variant="secondary"
        onClick={async () => {
          const picked = await onPick();
          if (picked) onChange(picked);
        }}
      >
        <FolderOpen className="w-3.5 h-3.5" />
        浏览
      </Button>
    ) : null}
  </div>
);
