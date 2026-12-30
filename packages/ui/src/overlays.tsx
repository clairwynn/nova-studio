import { useEffect, useRef, type FC, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

export interface OverlayLayerOptions {
  open: boolean;
  locked?: boolean;
  containerRef: RefObject<HTMLElement | null>;
  initialFocus?: (container: HTMLElement) => HTMLElement | null;
  autoFocus?: boolean;
  trapFocus?: boolean;
  onKeyDown?: (event: KeyboardEvent) => void;
}

interface OverlayEntry {
  options: OverlayLayerOptions;
  open: boolean;
  previousFocus: HTMLElement | null;
}

const FOCUSABLE = 'textarea,button,a[href],select,input,[tabindex]:not([tabindex="-1"])';
const ENTER_BLOCK = 'textarea,button,a,select,[role=tooltip],[role=button],[contenteditable=true]';
const OVERLAY_Z_BASE = 100;
const OVERLAY_Z_STEP = 2;
const OVERLAY_Z_MAX = 298; // Always strictly below --stelaxis-z-toast (300)
const stack: OverlayEntry[] = [];
const changeListeners = new Set<() => void>();
let listeningWindow: Window | undefined;

const getActive = (): HTMLElement | null => (globalThis.document?.activeElement as HTMLElement | null) ?? null;
const hasModifier = (event: KeyboardEvent): boolean => event.altKey || event.ctrlKey || event.metaKey;
const navigable = (element: HTMLElement): boolean =>
  !element.matches?.(':disabled') &&
  !(element as HTMLButtonElement).disabled &&
  !element.hidden &&
  (element as HTMLInputElement).type !== 'hidden' &&
  element.tabIndex >= 0 &&
  element.getAttribute?.('aria-hidden') !== 'true' &&
  element.getClientRects?.().length !== 0;

function cycleFocus(event: KeyboardEvent, root: HTMLElement | null): void {
  if (!root?.querySelectorAll) return;
  event.preventDefault();
  const options = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(navigable);
  if (!options.length) {
    root.focus?.();
    return;
  }
  const current = options.indexOf(getActive() as HTMLElement);
  const next = current < 0
    ? (event.shiftKey ? options.length - 1 : 0)
    : (current + (event.shiftKey ? -1 : 1) + options.length) % options.length;
  options[next]?.focus?.();
}

function onOverlayKey(event: KeyboardEvent): void {
  const options = stack.at(-1)?.options;
  if (!options || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Tab' && !hasModifier(event) && options.trapFocus !== false) {
    cycleFocus(event, options.containerRef.current);
    return;
  }
  if (options.locked) {
    if (event.key === 'Escape' || event.key === 'Enter') {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    return;
  }
  options.onKeyDown?.(event);
}

function updateStack(entry: OverlayEntry, open: boolean): void {
  const previous = stack.indexOf(entry);
  if (previous >= 0) stack.splice(previous, 1);
  if (open) stack.push(entry);

  for (const [index, layer] of stack.entries()) {
    const wrapper = layer.options.containerRef.current?.closest?.<HTMLElement>('[data-stelaxis-overlay]');
    const zIndex = Math.min(OVERLAY_Z_BASE + index * OVERLAY_Z_STEP, OVERLAY_Z_MAX);
    wrapper?.style?.setProperty?.('z-index', String(zIndex));
  }

  const nextWindow = stack.length > 0 ? globalThis.window : undefined;
  if (listeningWindow !== nextWindow) {
    listeningWindow?.removeEventListener('keydown', onOverlayKey);
    nextWindow?.addEventListener('keydown', onOverlayKey);
    listeningWindow = nextWindow;
  }
  for (const listener of changeListeners) listener();
}

export function observeOverlayChanges(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
}

export const hasLockedOverlay = (): boolean => stack.some(({ options }) => options.locked);
export const hasActiveOverlay = (): boolean => stack.length > 0;
export const isTopOverlay = (container: HTMLElement | null): boolean =>
  container !== null && stack.at(-1)?.options.containerRef.current === container;

export function useOverlayLayer(options: OverlayLayerOptions): void {
  const entry = useRef<OverlayEntry>({ open: false, options, previousFocus: null }).current;
  if (options.open && !entry.open) entry.previousFocus = getActive();
  entry.options = options;
  entry.open = options.open;

  useEffect(() => {
    if (!options.open) return;
    const { previousFocus } = entry;
    const root = entry.options.containerRef.current;
    updateStack(entry, true);
    if (root && entry.options.autoFocus !== false) {
      const initial = entry.options.initialFocus?.(root);
      if (initial) initial.focus();
      else if (!root.contains?.(getActive())) root.focus?.();
    }
    return () => {
      const top = stack.at(-1) === entry;
      const ownedFocus = (entry.options.containerRef.current ?? root)?.contains?.(getActive());
      updateStack(entry, false);
      if (top || ownedFocus) {
        const lower = stack.at(-1)?.options.containerRef.current;
        const previous = previousFocus?.isConnected === false ? null : previousFocus;
        (lower ? (lower.contains?.(previous) ? previous : lower) : previous)?.focus?.();
      }
    };
  }, [options.open]);
}

export function withinTopOverlay(container: HTMLElement | null): boolean {
  const panel = stack.at(-1)?.options.containerRef.current;
  return !panel || (container !== null && panel.contains(container));
}

export function renderOverlayPortal(content: ReactNode): ReactNode {
  const body = globalThis.document?.body;
  return body ? createPortal(content, body) : content;
}

function isBlockedEnter(target: EventTarget | null): boolean {
  const element = target as { tagName?: string; isContentEditable?: boolean; closest?: (selector: string) => unknown } | null;
  if (!element) return false;
  if (element.isContentEditable) return true;
  return Boolean(element.closest
    ? element.closest(ENTER_BLOCK)
    : element.tagName && ENTER_BLOCK.split(',', 4).includes(element.tagName.toLowerCase()));
}

function findCancel(root: HTMLElement): HTMLElement | null {
  const buttons = [...root.querySelectorAll<HTMLButtonElement>('button')].filter(navigable);
  return buttons.find((button) => button.hasAttribute('data-stelaxis-cancel'))
    ?? buttons.find((button) => (button.textContent ?? '').trim() === '取消')
    ?? buttons.find((button) => button.hasAttribute('data-stelaxis-dismiss'))
    ?? null;
}

export interface ModalProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  maxWidthClass?: string;
  closeDisabled?: boolean;
  onConfirm?: () => void;
  confirmDisabled?: boolean;
  dangerous?: boolean;
}

interface DialogOptions extends ModalProps {
  drawer?: boolean;
  wide?: boolean;
  subtitle?: string;
}

function useDialog({
  open, title, onClose, children, drawer, wide, subtitle, maxWidthClass = 'max-w-lg',
  closeDisabled, onConfirm, confirmDisabled, dangerous,
}: DialogOptions) {
  const panel = useRef<HTMLElement>(null);
  useOverlayLayer({
    open,
    locked: closeDisabled,
    containerRef: panel,
    initialFocus: dangerous ? findCancel : undefined,
    onKeyDown: (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose();
        return;
      }
      if (event.key !== 'Enter') return;
      if (dangerous) {
        const active = getActive();
        const button = active?.closest?.<HTMLButtonElement>('button');
        const explicitButton = button && !button.disabled && panel.current?.contains(button)
          && (button.type === 'button' || button.form === null);
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat && !hasModifier(event) && !event.shiftKey && explicitButton) button.click();
        return;
      }
      if (onConfirm && !confirmDisabled && !event.repeat && !hasModifier(event) && !event.shiftKey
          && !isBlockedEnter(event.target) && !isBlockedEnter(getActive())) {
        event.preventDefault();
        event.stopImmediatePropagation();
        onConfirm();
      }
    },
  });
  if (!open) return null;

  const close = () => {
    if (!closeDisabled) onClose();
  };
  const Tag = drawer ? 'aside' : 'div';
  return renderOverlayPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-stelaxis-overlay=""
      className={`stelaxis-overlay fixed inset-0 flex ${drawer ? 'justify-end' : 'items-center justify-center p-4'}`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <Tag
        ref={panel as RefObject<HTMLDivElement>}
        tabIndex={-1}
        style={{
          background: 'var(--stelaxis-surface-elevated)',
          borderColor: 'var(--stelaxis-border)',
          boxShadow: 'var(--stelaxis-shadow-md)',
        }}
        className={`flex w-full min-w-0 flex-col outline-none ${drawer ? (wide ? 'h-full max-w-[760px] border-l' : 'h-full max-w-[380px] border-l') : `stelaxis-modal-panel rounded-2xl border ${maxWidthClass}`}`}
      >
        <div
          style={{ borderColor: 'var(--stelaxis-border)' }}
          className="flex shrink-0 items-center justify-between gap-3 border-b px-5 py-3.5"
        >
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <h3 className="text-sm font-semibold">{title}</h3>
            {drawer && subtitle && <p className="mt-0.5 text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>{subtitle}</p>}
          </div>
          <button
            type="button"
            data-stelaxis-dismiss=""
            disabled={closeDisabled}
            onClick={close}
            aria-label={drawer ? '关闭检查器' : '关闭弹窗'}
            className="stelaxis-overlay-close inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className={`min-h-0 flex-1 overflow-y-auto p-5 ${drawer ? 'space-y-4' : ''}`}>{children}</div>
      </Tag>
    </div>,
  );
}

export const Modal: FC<ModalProps> = (props) => useDialog(props);

export const InspectorDrawer: FC<Pick<DialogOptions, 'open' | 'title' | 'subtitle' | 'onClose' | 'children' | 'wide'>> =
  (props) => useDialog({ ...props, drawer: true });
