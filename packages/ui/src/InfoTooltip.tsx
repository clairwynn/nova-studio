import { useEffect, useId, useRef, useState, type FC, type ReactNode } from 'react';

export interface InfoTooltipProps {
  content: ReactNode;
  label?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  className?: string;
}

const POS = {
  top: 'bottom-full left-1/2 -translate-x-1/2 pb-1.5',
  bottom: 'top-full left-1/2 -translate-x-1/2 pt-1.5',
  left: 'right-full top-1/2 -translate-y-1/2 pr-1.5',
  right: 'left-full top-1/2 -translate-y-1/2 pl-1.5',
};

const isEmpty = (n: ReactNode): boolean =>
  n == null || typeof n === 'boolean' || (typeof n === 'string' ? !n.trim() : Array.isArray(n) && n.every(isEmpty));

export const InfoTooltip: FC<InfoTooltipProps> = ({ content, label, side = 'top', className }) => {
  const id = useId();
  const root = useRef<HTMLSpanElement>(null);
  const pop = useRef<HTMLSpanElement>(null);
  const flags = useRef(0);
  const [open, setOpen] = useState(false);

  const empty = isEmpty(content);
  const isOpen = open && !empty;
  const closeOut = (t: EventTarget | null) => {
    if (!root.current?.contains(t as Node | null)) {
      flags.current = 0;
      setOpen(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    const doc = document;
    const win = window;
    const el = pop.current;
    const s = el?.style;
    if (el && s) {
      s.translate = '';
      const r = el.getBoundingClientRect();
      if (r.width || r.height) {
        const c = (l: number, h: number, m: number) => (l < 8 ? 8 - l : Math.min(0, m - 8 - h));
        s.translate = `${c(r.left, r.right, win.innerWidth)}px ${c(r.top, r.bottom, win.innerHeight)}px`;
      }
    }
    const onKey = (e: Event) => {
      const k = e as KeyboardEvent;
      if (k.key !== 'Escape' || k.isComposing || k.keyCode === 229) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      flags.current &= 1;
      setOpen(false);
    };
    const onOut = (e: Event) => closeOut(e.target);
    const bind = (on: boolean) => {
      const m = on ? 'addEventListener' : 'removeEventListener';
      win[m]('keydown', onKey, true);
      doc[m]('mousedown', onOut);
      doc[m]('touchstart', onOut);
    };
    bind(true);
    return () => bind(false);
  }, [isOpen, side]);

  if (empty) return null;

  return (
    <span
      ref={root}
      className={`relative inline-flex items-center${className ? ` ${className}` : ''}`}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => {
        if (!flags.current) setOpen(false);
      }}
      onFocus={() => {
        flags.current |= 1;
        setOpen(true);
      }}
      onBlur={(e) => closeOut(e.relatedTarget)}
    >
      <button
        type="button"
        aria-label={label?.trim() || '查看说明'}
        aria-expanded={isOpen}
        aria-describedby={isOpen ? id : undefined}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen(Boolean((flags.current ^= 2) & 2));
        }}
        style={{ color: isOpen ? 'var(--nova-accent)' : 'var(--nova-text-muted)' }}
        className="inline-flex items-center justify-center shrink-0 cursor-pointer w-4 h-4 rounded-full border border-current opacity-80 hover:opacity-100 outline-none focus:ring-2 focus:ring-[#007aff]/25"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M3.1 3.7a1.9 1.9 0 113.1 1.5Q5 6 5 6.8m0 1.5h.01" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      </button>
      {isOpen && (
        <span ref={pop} className={`absolute z-50 ${POS[side]}`}>
          <span
            id={id}
            role="tooltip"
            style={{
              background: 'var(--nova-surface-elevated)',
              borderColor: 'var(--nova-border-strong)',
              boxShadow: 'var(--nova-shadow-md)',
              color: 'var(--nova-text)',
            }}
            className="block w-max max-w-[260px] whitespace-normal break-words rounded-lg border px-2.5 py-1.5 text-left text-[11px] font-normal leading-relaxed"
          >
            {content}
          </span>
        </span>
      )}
    </span>
  );
};
