import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

interface LogEntry { seq?: number; level?: string; message: string; createdAt?: number }
interface VisualLine { id: string; text: string; level?: string }

const lineHeight = 20;
const overscan = 3;
const defaultHeight = 360;
function visibleWindow(top: number, height: number) {
  return {
    start: Math.max(0, Math.floor(top / lineHeight) - overscan),
    end: Math.ceil((top + height) / lineHeight) + overscan,
  };
}

export function TerminalLog({
  lines, maxHeightClass = 'max-h-[360px]',
}: { lines: LogEntry[]; maxHeightClass?: string }) {
  const viewport = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const anchor = useRef<{ id: string; offset: number } | undefined>(undefined);
  const rows = useMemo(() => lines.flatMap((entry, index) => {
    const id = entry.seq === undefined ? `index-${index}` : `seq-${entry.seq}`;
    return entry.message.split(/\r\n?|\n/).map((text, subline): VisualLine => ({
      id: `${id}-${subline}`, text, level: entry.level,
    }));
  }), [lines]);
  const [range, setRange] = useState(() =>
    visibleWindow(Math.max(0, rows.length * lineHeight - defaultHeight), defaultHeight));
  const updateWindow = useCallback((element: HTMLDivElement) => {
    const next = visibleWindow(element.scrollTop, element.clientHeight || defaultHeight);
    setRange(current => current.start === next.start && current.end === next.end ? current : next);
  }, []);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    if (follow.current) element.scrollTop = element.scrollHeight;
    else if (anchor.current) {
      const selected = anchor.current;
      const index = rows.findIndex(row => row.id === selected.id);
      element.scrollTop = index >= 0 ? index * lineHeight + selected.offset : 0;
    }
    updateWindow(element);
  }, [rows, updateWindow]);

  useEffect(() => {
    const element = viewport.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (follow.current) element.scrollTop = element.scrollHeight;
      updateWindow(element);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [updateWindow]);

  return (
    <div
      ref={viewport} role="region" aria-label="运行日志" tabIndex={0}
      onScroll={({ currentTarget: element }) => {
        const top = element.scrollTop;
        follow.current = element.scrollHeight - top - element.clientHeight <= 40;
        const first = Math.floor(top / lineHeight);
        const row = rows[first];
        anchor.current = row ? { id: row.id, offset: top - first * lineHeight } : undefined;
        updateWindow(element);
      }}
      style={{
        background: 'var(--stelaxis-terminal-bg)', color: 'var(--stelaxis-terminal-fg)',
        borderColor: 'var(--stelaxis-border)', overflowAnchor: 'none',
      }}
      className={`rounded-xl border px-3.5 font-mono text-xs overflow-auto ${maxHeightClass}`}
    >
      {rows.length ? (
        <div role="list" style={{ height: rows.length * lineHeight, paddingTop: Math.min(range.start, rows.length) * lineHeight, boxSizing: 'border-box' }}>
          {rows.slice(range.start, range.end).map((row, index) => (
            <div key={row.id} role="listitem" aria-posinset={range.start + index + 1} aria-setsize={rows.length}
              style={{ height: lineHeight, lineHeight: `${lineHeight}px` }}
              className={`whitespace-pre w-max ${row.level === 'error' ? 'text-red-400' : row.level === 'warn' ? 'text-amber-300' : ''}`}
            >{row.text}</div>
          ))}
        </div>
      ) : <div className="py-3">暂无日志输出...</div>}
    </div>
  );
}
