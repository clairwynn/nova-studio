import { useEffect, useId, useRef, useState, type FC, type ReactNode } from 'react';
import { observeOverlayChanges, renderOverlayPortal, withinTopOverlay } from './overlays.js';

export interface InfoTooltipProps {
  content: ReactNode;
  label?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  className?: string;
}

const isEmpty = (node: ReactNode): boolean =>
  node == null || typeof node === 'boolean'
  || (typeof node === 'string' ? !node.trim() : Array.isArray(node) && node.every(isEmpty));

function positionTooltip(anchor: HTMLElement, popup: HTMLElement, side: NonNullable<InfoTooltipProps['side']>): void {
  const target = anchor.getBoundingClientRect?.();
  const box = popup.getBoundingClientRect?.();
  if (!target || !box) return;
  const gap = 6;
  const margin = 8;
  const midX = target.left + target.width / 2;
  const midY = target.top + target.height / 2;
  const candidates = {
    top: { x: midX - box.width / 2, y: target.top - box.height - gap },
    bottom: { x: midX - box.width / 2, y: target.bottom + gap },
    left: { x: target.left - box.width - gap, y: midY - box.height / 2 },
    right: { x: target.right + gap, y: midY - box.height / 2 },
  };
  const fallback = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' } as const;
  const { innerWidth, innerHeight } = window;
  const fits = ({ x, y }: { x: number; y: number }) =>
    x >= margin && y >= margin && x + box.width <= innerWidth - margin && y + box.height <= innerHeight - margin;
  const primary = candidates[side];
  const alternate = candidates[fallback[side]];
  const point = fits(primary) || !fits(alternate) ? primary : alternate;
  const clamp = (value: number, size: number, limit: number) => Math.max(margin, Math.min(value, limit - size - margin));
  popup.style.left = clamp(point.x, box.width, innerWidth) + 'px';
  popup.style.top = clamp(point.y, box.height, innerHeight) + 'px';
  popup.style.visibility = 'visible';
}

export const InfoTooltip: FC<InfoTooltipProps> = ({ content, label, side = 'top', className }) => {
  const id = useId();
  const root = useRef<HTMLSpanElement>(null);
  const popup = useRef<HTMLSpanElement>(null);
  const flags = useRef(0);
  const [open, setOpen] = useState(false);
  const empty = isEmpty(content);
  const isOpen = open && !empty;

  const closeIfOutside = (target: EventTarget | null) => {
    if (!root.current?.contains(target as Node | null) && !popup.current?.contains(target as Node | null)) {
      flags.current = 0;
      setOpen(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    const place = () => {
      if (root.current && popup.current) positionTooltip(root.current, popup.current, side);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || !withinTopOverlay(root.current)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      flags.current &= 1;
      setOpen(false);
    };
    const onOutside = (event: Event) => closeIfOutside(event.target);
    const unsubscribe = observeOverlayChanges(() => {
      if (!withinTopOverlay(root.current)) setOpen(false);
    });

    place();
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    document.addEventListener('mousedown', onOutside);
    document.addEventListener('touchstart', onOutside);
    return () => {
      unsubscribe();
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
      document.removeEventListener('mousedown', onOutside);
      document.removeEventListener('touchstart', onOutside);
    };
  }, [isOpen, side]);

  if (empty) return null;
  const show = () => {
    if (withinTopOverlay(root.current)) setOpen(true);
  };

  return (
    <span
      ref={root}
      className={'relative inline-flex items-center' + (className ? ' ' + className : '')}
      onMouseEnter={show}
      onMouseLeave={() => {
        if (!flags.current) setOpen(false);
      }}
      onFocus={() => {
        flags.current |= 1;
        show();
      }}
      onBlur={(event) => closeIfOutside(event.relatedTarget)}
    >
      <button
        type="button"
        aria-label={label?.trim() || '查看说明'}
        aria-expanded={isOpen}
        aria-describedby={isOpen ? id : undefined}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (withinTopOverlay(root.current)) setOpen(Boolean((flags.current ^= 2) & 2));
        }}
        style={{ color: isOpen ? 'var(--stelaxis-accent)' : 'var(--stelaxis-text-muted)' }}
        className="inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full border border-current hover:bg-[color:var(--stelaxis-surface-hover)]"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M3.1 3.7a1.9 1.9 0 113.1 1.5Q5 6 5 6.8m0 1.5h.01" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      </button>
      {isOpen && renderOverlayPortal(
        <span
          ref={popup}
          id={id}
          role="tooltip"
          style={{
            visibility: 'hidden',
            maxWidth: 'min(260px, calc(100vw - 16px))',
            background: 'var(--stelaxis-surface-elevated)',
            borderColor: 'var(--stelaxis-border-strong)',
            boxShadow: 'var(--stelaxis-shadow-md)',
            color: 'var(--stelaxis-text)',
          }}
          className="fixed z-[160] block w-max whitespace-normal rounded-lg border px-2.5 py-1.5 text-left text-xs font-normal leading-relaxed [overflow-wrap:anywhere]"
        >
          {content}
        </span>,
      )}
    </span>
  );
};
