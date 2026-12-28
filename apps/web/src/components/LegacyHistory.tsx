import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, Copy, History } from 'lucide-react';
import type { RunEventRecord, RunRecord } from '@stelaxis/plugin-sdk';
import { Badge, Button, EmptyState, InspectorDrawer, TerminalLog } from '@stelaxis/ui';
import { apiFetch } from '../lib/api.js';
import { useToast } from '../lib/toast.js';

type ArchiveRun = RunRecord & { legacyReadOnly: true; legacyStatus: string };
interface Page {
  runs: ArchiveRun[];
  status: { status: 'imported' | 'already_imported' | 'missing' | 'unavailable' | 'same_file'; runs: number };
}
const SIZE = 25;
const base = '/api/core/legacy/runs';
const muted = { color: 'var(--stelaxis-text-secondary)' };
const text = (value: string) => ({
  stopped: '已停止', completed: '已完成', failed: '失败', running: '当时运行中', paused: '当时已暂停',
} as Record<string, string>)[value] ?? '已归档';
const dateOf = (n: number) => n > 0 ? new Date(n).toLocaleString() : '时间未知';

function Location({ label, value }: { label: string; value: string }) {
  const { toast } = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      toast('success', '已复制路径');
    } catch {
      toast('warning', '复制失败，可选中文字手动复制');
    }
  };
  return <div className="flex items-center gap-2 text-xs min-w-0">
    <span className="shrink-0" style={muted}>{label}</span>
    <code title={value} className="truncate select-text">{value}</code>
    <button type="button" aria-label={'复制' + label} onClick={() => void copy()} className="p-1.5 ml-auto shrink-0 rounded-md hover:bg-[var(--stelaxis-surface-hover)]">
      <Copy className="w-3.5 h-3.5" />
    </button>
  </div>;
}

function ArchivePanel({ close }: { close: () => void }) {
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ['legacy.history', offset],
    queryFn: ({ signal }) => apiFetch<Page>(base + '?limit=' + SIZE + '&offset=' + offset, { signal }),
    staleTime: Infinity,
  });
  const detail = useQuery({
    queryKey: ['legacy.detail', selected],
    queryFn: ({ signal }) => apiFetch<{ run: ArchiveRun; logs: RunEventRecord[] }>(base + '/' + encodeURIComponent(selected!), { signal }),
    enabled: selected !== null, staleTime: Infinity,
  });
  const page = list.data;
  const count = page?.status.runs ?? 0;
  const entry = selected && detail.data?.run.id === selected ? detail.data : null;
  const active = selected ? detail : list;
  const unavailable = page?.status.status === 'unavailable' || page?.status.status === 'same_file';
  return <InspectorDrawer open title="旧版历史" subtitle="只读 · 旧版引擎已退役" onClose={close}>
    {selected && <Button size="sm" onClick={() => setSelected(null)}><ArrowLeft className="w-4 h-4" />返回列表</Button>}
    {active.isPending ? <p role="status" className="text-sm" style={muted}>正在读取历史记录…</p> :
      active.isError ? <div role="alert" className="text-sm">历史记录读取失败 <Button size="sm" onClick={() => void active.refetch()}>重试</Button></div> :
      entry ? <>
        <h3 className="text-sm font-semibold break-all">{entry.run.title}</h3>
        <div className="flex gap-2 flex-wrap items-center text-xs" style={muted}>
          <Badge>{text(entry.run.legacyStatus)}</Badge>{dateOf(entry.run.startedAt)}
        </div>
        {entry.run.metrics.localOutputPath && <Location label="本机产物" value={entry.run.metrics.localOutputPath} />}
        {entry.run.metrics.driveOutputPath && <Location label="云端产物" value={entry.run.metrics.driveOutputPath} />}
        {entry.logs.length ? <><p className="text-xs" style={muted}>最近 {entry.logs.length} 条日志</p><TerminalLog lines={entry.logs} /></> : <EmptyState title="没有日志" />}
      </> : unavailable ? <EmptyState title="暂时无法读取旧版历史" description="旧版数据保持原样。关闭旧版后重新打开应用可重试。" /> :
      !page?.runs.length ? <EmptyState title="暂无旧版历史" /> :
      <>
        <div className="flex items-center justify-between gap-2 text-xs" style={muted}>
          <span>{offset + 1}–{offset + page.runs.length} / {count}</span>
          <div className="flex gap-1">
            <Button size="sm" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - SIZE))}>上一页</Button>
            <Button size="sm" disabled={offset + SIZE >= count} onClick={() => setOffset(offset + SIZE)}>下一页</Button>
          </div>
        </div>
        <ul className="min-w-0 space-y-1">
          {page.runs.map(run => <li key={run.id}>
            <button type="button" className="w-full text-left p-3 flex items-center gap-2 rounded-xl hover:bg-[var(--stelaxis-surface-hover)]"
              onClick={() => setSelected(run.id)}>
              <span className="flex-1 min-w-0">
                <span className="block text-sm font-medium truncate" title={run.title}>{run.title}</span>
                <span className="block mt-1 text-xs" style={muted}>{dateOf(run.startedAt)}</span>
              </span>
              <Badge>{text(run.legacyStatus)}</Badge><ChevronRight className="w-4 h-4 shrink-0" />
            </button>
          </li>)}
        </ul>
      </>}
  </InspectorDrawer>;
}

export function LegacyHistory() {
  const [open, setOpen] = useState(false);
  return <>
    <Button size="sm" onClick={() => setOpen(true)}><History className="w-4 h-4" />旧版历史</Button>
    {open && <ArchivePanel close={() => setOpen(false)} />}
  </>;
}