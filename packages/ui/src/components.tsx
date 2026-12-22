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
  type RefObject,
} from 'react';
import { X, FolderOpen } from 'lucide-react';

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
  primary: { background: 'var(--nova-accent)', color: '#fff' },
  ink: { background: 'var(--nova-ink)', color: 'var(--nova-ink-fg)' },
  danger: { background: 'var(--nova-red)', color: '#fff' },
  ghost: { background: 'transparent', color: 'var(--nova-text-secondary)' },
  secondary: { ...FIELD_S, boxShadow: 'var(--nova-shadow-sm)' },
};

export const Button: FC<ButtonProps> = ({ variant = 'secondary', size = 'md', className, style, ...rest }) => (
  <button
    {...rest}
    style={{ ...BTN_V[variant], ...style }}
    className={cn(
      'inline-flex items-center justify-center font-medium border border-transparent whitespace-nowrap shrink-0 transition select-none cursor-pointer hover:opacity-90 disabled:opacity-40',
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
  'w-full px-3 rounded-xl border text-[13px] outline-none transition focus:ring-2 focus:ring-[#007aff]/25 disabled:opacity-40';
export const Input = mkEl('input', `${FIELD_CLS} h-9 placeholder:text-[color:var(--nova-text-muted)]`, FIELD_S);
export const Textarea = mkEl('textarea', `${FIELD_CLS} py-2 placeholder:text-[color:var(--nova-text-muted)]`, FIELD_S);
export const Select = mkEl('select', `${FIELD_CLS} h-9`, FIELD_S);

const DOT_C = { idle: 'var(--nova-text-muted)', active: 'var(--nova-green)', warning: 'var(--nova-amber)', error: 'var(--nova-red)' };

export const StatusDot: FC<{ tone: keyof typeof DOT_C; pulse?: boolean; label?: string }> = ({ tone, pulse, label }) => (
  <span className="inline-flex items-center gap-1.5 text-xs font-medium">
    <span style={{ background: DOT_C[tone] }} className={cn('w-2 h-2 rounded-full shrink-0', pulse && 'animate-pulse')} />
    {label && <span style={{ color: 'var(--nova-text-secondary)' }}>{label}</span>}
  </span>
);

const BADGE_S: Record<string, CSSProperties> = {
  neutral: { background: 'var(--nova-surface-hover)', color: 'var(--nova-text-secondary)' },
  accent: { background: 'var(--nova-accent-soft)', color: 'var(--nova-accent)' },
  success: { background: 'rgba(52,199,89,.14)', color: 'var(--nova-green)' },
  warning: { background: 'rgba(255,149,0,.14)', color: 'var(--nova-amber)' },
  danger: { background: 'rgba(255,59,48,.14)', color: 'var(--nova-red)' },
};

export const Badge: FC<{
  children: ReactNode;
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  className?: string;
}> = ({ children, tone = 'neutral', className }) => (
  <span style={BADGE_S[tone]} className={cn('inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium', className)}>
    {children}
  </span>
);

export const Switch: FC<{ checked: boolean; onChange: (next: boolean) => void; disabled?: boolean; label?: string }> = ({
  checked,
  onChange,
  disabled,
  label,
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className="inline-flex items-center gap-2 shrink-0 cursor-pointer disabled:opacity-40 select-none"
  >
    <span
      style={{ background: checked ? 'var(--nova-accent)' : 'var(--nova-border-strong)' }}
      className="inline-flex h-5 w-9 items-center rounded-full p-0.5 transition"
    >
      <span className={cn('w-4 h-4 rounded-full bg-white shadow transition', checked && 'translate-x-4')} />
    </span>
    {label && <span className="text-[13px]">{label}</span>}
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
    {hint && <div className="text-[11px] mt-1 truncate" style={{ color: 'var(--nova-text-muted)' }}>{hint}</div>}
  </Card>
);

export interface OverlayLayerOptions {
  open: boolean;
  locked?: boolean;
  containerRef: RefObject<HTMLElement | null>;
  onKeyDown?: (e: KeyboardEvent) => void;
}

interface OverlayEntry {
  l: boolean;
  r: RefObject<HTMLElement | null>;
  k?: (e: KeyboardEvent) => void;
  o: boolean;
  p: HTMLElement | null;
}

const FOCUSABLE = 'textarea,button,a[href],select,input,[tabindex]:not([tabindex="-1"])';
const ENTER_BLOCK = 'textarea,button,a,select,[role=tooltip],[role=button],[contenteditable=true]';
const stack: OverlayEntry[] = [];
let winRef: Window | undefined;

const getActive = (): HTMLElement | null => (globalThis.document?.activeElement as HTMLElement | null) ?? null;
const hasMod = (e: KeyboardEvent): boolean => e.altKey || e.ctrlKey || e.metaKey;

function onOverlayKey(e: KeyboardEvent): void {
  const top = stack.at(-1);
  if (!top || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  const k = e.key;
  if (k === 'Tab' && !hasMod(e)) {
    const root = top.r.current;
    if (!root?.querySelectorAll) return;
    e.preventDefault();
    const list = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
      (el) =>
        !(
          (el as HTMLButtonElement).disabled ||
          el.hidden ||
          (el as HTMLInputElement).type === 'hidden' ||
          el.tabIndex < 0 ||
          el.getAttribute?.('aria-hidden') === 'true' ||
          el.getClientRects?.().length === 0
        ),
    );
    const n = list.length;
    const d = e.shiftKey ? -1 : 1;
    const i = list.indexOf(getActive() as HTMLElement);
    (n ? list[((i < 0 ? (d < 0 ? 0 : -1) : i) + d + n) % n] : root)?.focus?.();
  } else if (top.l) {
    if (k === 'Escape') e.preventDefault();
    if (k === 'Escape' || k === 'Enter') e.stopPropagation();
  } else {
    top.k?.(e);
  }
}

function syncStack(entry: OverlayEntry, add?: boolean): void {
  const i = stack.indexOf(entry);
  if (i >= 0) stack.splice(i, 1);
  if (add) stack.push(entry);
  const w = stack.length ? globalThis.window : undefined;
  if (winRef !== w) {
    winRef?.removeEventListener('keydown', onOverlayKey);
    w?.addEventListener('keydown', onOverlayKey);
    winRef = w;
  }
}

export const hasLockedOverlay = (): boolean => stack.some((e) => e.l);

export function useOverlayLayer({ open, locked, containerRef, onKeyDown }: OverlayLayerOptions): void {
  const e = useRef<OverlayEntry>({ l: false, r: containerRef, o: false, p: null }).current;
  e.l = Boolean(locked);
  e.r = containerRef;
  e.k = onKeyDown;
  if (open && !e.o) e.p = getActive();
  e.o = open;

  useEffect(() => {
    if (!open) return;
    const prev = e.p;
    const root = e.r.current;
    syncStack(e, true);
    if (root && !root.contains?.(getActive())) root.focus?.();
    return () => {
      const top = stack.at(-1) === e;
      syncStack(e);
      if (top || (e.r.current ?? root)?.contains?.(getActive())) {
        const nr = stack.at(-1)?.r.current;
        const p = prev?.isConnected === false ? null : prev;
        (stack.length ? (nr?.contains?.(p) ? p : nr) : p)?.focus?.();
      }
    };
  }, [open]);
}

function isBlockedEnter(t: EventTarget | null): boolean {
  const el = t as { tagName?: string; isContentEditable?: boolean; closest?: (s: string) => unknown } | null;
  return Boolean(
    el &&
      (el.isContentEditable ||
        (el.closest ? el.closest(ENTER_BLOCK) : el.tagName && ENTER_BLOCK.split(',', 4).includes(el.tagName.toLowerCase()))),
  );
}

function useDialog(
  open: boolean,
  title: string,
  onClose: () => void,
  body: ReactNode,
  asDrawer?: boolean,
  extra?: string,
  locked?: boolean,
  onConfirm?: () => void,
  confirmDisabled?: boolean,
) {
  const ref = useRef<HTMLElement>(null);
  useOverlayLayer({
    open,
    locked,
    containerRef: ref,
    onKeyDown: (e) => {
      const fn =
        e.key === 'Escape'
          ? onClose
          : e.key === 'Enter' &&
              onConfirm &&
              !confirmDisabled &&
              !e.repeat &&
              !hasMod(e) &&
              !e.shiftKey &&
              !isBlockedEnter(e.target) &&
              !isBlockedEnter(getActive())
            ? onConfirm
            : null;
      if (fn) {
        e.preventDefault();
        e.stopPropagation();
        fn();
      }
    },
  });
  if (!open) return null;
  const close = () => {
    if (!locked) onClose();
  };
  const Tag = (asDrawer ? 'aside' : 'div') as 'aside';
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className={cn(
        'fixed inset-0 z-50 flex bg-black/25 backdrop-blur-sm',
        asDrawer ? 'justify-end' : 'items-center justify-center p-4',
      )}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <Tag
        ref={ref}
        tabIndex={-1}
        style={{
          background: 'var(--nova-surface-elevated)',
          borderColor: 'var(--nova-border)',
          boxShadow: 'var(--nova-shadow-md)',
        }}
        className={cn(
          'w-full flex flex-col outline-none',
          asDrawer ? 'max-w-[380px] h-full border-l' : 'max-h-[90vh] rounded-2xl overflow-hidden border',
          !asDrawer && extra,
        )}
      >
        <div
          style={{ borderColor: 'var(--nova-border)' }}
          className="px-5 py-3.5 border-b flex items-center justify-between gap-3 shrink-0"
        >
          {asDrawer ? (
            <div className="min-w-0">
              <div className="text-sm font-semibold truncate">{title}</div>
              {extra && <div className="text-xs mt-0.5 truncate" style={{ color: 'var(--nova-text-secondary)' }}>{extra}</div>}
            </div>
          ) : (
            <h3 className="text-sm font-semibold min-w-0">{title}</h3>
          )}
          <Button type="button" variant="ghost" size="sm" disabled={locked} onClick={close} aria-label={asDrawer ? '关闭检查器' : '关闭弹窗'}>
            <X className="w-4 h-4" />
          </Button>
        </div>
        <div className={cn('flex-1 overflow-y-auto p-5', asDrawer && 'space-y-4')}>{body}</div>
      </Tag>
    </div>
  );
}

export const InspectorDrawer: FC<{
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
}> = ({ open, title, subtitle, onClose, children }) => useDialog(open, title, onClose, children, true, subtitle);

export interface ModalProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  maxWidthClass?: string;
  closeDisabled?: boolean;
  onConfirm?: () => void;
  confirmDisabled?: boolean;
}

export const Modal: FC<ModalProps> = ({
  open,
  title,
  onClose,
  children,
  maxWidthClass = 'max-w-lg',
  closeDisabled,
  onConfirm,
  confirmDisabled,
}) => useDialog(open, title, onClose, children, false, maxWidthClass, closeDisabled, onConfirm, confirmDisabled);

export const EmptyState: FC<{ title: string; description?: string; action?: ReactNode }> = ({ title, description, action }) => (
  <div className="py-12 px-6 text-center flex flex-col items-center justify-center min-w-0">
    <div className="text-sm font-semibold">{title}</div>
    {description && (
      <p title={description} className="text-xs mt-1.5 w-full max-w-md truncate" style={{ color: 'var(--nova-text-secondary)' }}>
        {description}
      </p>
    )}
    {action && <div className="mt-4">{action}</div>}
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
        <div className="opacity-50">暂无日志输出...</div>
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
