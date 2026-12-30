import React, { useEffect, useState } from 'react';
import { Badge, Button, Select } from '@stelaxis/ui';
import type { LocalModel } from '../workflowInspection.js';
import { size, type FleetApi } from './useInstances.js';

export interface StoredModelChoice {
  id:string; identity:string; name:string; category:string;
  approxBytes?:number; precision?:string; requiresAuth?:boolean;
  place?:'cloud'|'local'|'drive'|'session';
}
const PLACE_LABELS: Record<'cloud'|'local'|'drive'|'session', string> = {
  cloud: '仅云端链接', local: '本机缓存', drive: '云盘缓存', session: '会话临时盘',
};
interface Props {
  api: FleetApi;
  storedAvailable: boolean;
  storedLocked: boolean;
  stored?: StoredModelChoice;
  onStored: (choice?: StoredModelChoice) => void;
  localIds: string[];
  onLocalIds: (ids: string[]) => void;
}

export function ComfyModelShelf(p: Props) {
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<LocalModel[]>([]);
  const [sources, setSources] = useState<StoredModelChoice[]>([]);
  const [fileId, setFileId] = useState('');
  const [precision, setPrecision] = useState<{dtype:string;bytes:number}[]>([]);
  const [notice, setNotice] = useState('');
  const [precisionError, setPrecisionError] = useState(false);
  const [version, refresh] = useState(0);
  const stored = p.storedAvailable && !p.storedLocked;
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController(), {signal} = controller;
    setNotice('');
    void p.api.get<{models:LocalModel[]}>('/local-models', signal)
      .then(result => { if (!signal.aborted) setModels(result.models); })
      .catch(() => { if (!signal.aborted) setNotice('本机模型目录暂时无法读取'); });
    if (stored) void p.api.get<{sources:StoredModelChoice[]}>('/model-sources?launch=1', signal)
      .then(result => { if (!signal.aborted) setSources(result.sources); })
      .catch(() => { if (!signal.aborted) setNotice('模型收藏暂时无法读取'); });
    return () => controller.abort();
  }, [p.api, open, stored, version]);
  useEffect(() => {
    if (!open || !fileId) return;
    const controller = new AbortController(), {signal} = controller;
    setPrecision([]); setPrecisionError(false);
    void p.api.get<{precision:{dtype:string;bytes:number}[]}>('/local-models?inspect=' + fileId, signal)
      .then(result => { if (!signal.aborted) setPrecision(result.precision); })
      .catch(() => { if (!signal.aborted) setPrecisionError(true); });
    return () => controller.abort();
  }, [p.api, open, fileId, version]);
  const candidate = models.find(file => file.id === fileId);
  const chosen = new Set(p.localIds);
  const storedListed = p.stored && sources.some(row => row.id === p.stored?.id && row.identity === p.stored?.identity);

  return <details className="rounded-xl border border-[var(--stelaxis-border)] p-3 space-y-3" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer text-xs font-medium">本机模型与收藏{chosen.size ? ' · 本机 ' + chosen.size + ' 项' : ''}{p.stored ? ' · 已选收藏' : ''}</summary>
    {open && <>
      <div className="flex flex-wrap gap-2">
        <Select aria-label="本机模型文件" value={candidate?.id ?? ''} onChange={e => setFileId(e.target.value)}>
          <option value="">选择本机模型文件</option>
          {models.map(file => <option value={file.id} key={file.id}>{file.folder}/{file.file} · {size(file.bytes)}</option>)}
        </Select>
        <Button size="sm" type="button" disabled={!candidate || chosen.has(fileId) || chosen.size >= 16}
          onClick={() => p.onLocalIds([...p.localIds,fileId])}>加入启动资产</Button>
        <Button size="sm" type="button" variant="ghost" onClick={() => refresh(n => n + 1)}>刷新</Button>
      </div>
      {candidate && <div className="flex flex-wrap gap-2 items-center text-xs">
        <Badge>{size(candidate.bytes)}</Badge>
        {precision.map(entry => <Badge key={entry.dtype}>{entry.dtype} · {size(entry.bytes)}</Badge>)}
        {precisionError && <span>暂时无法识别该文件的实际精度</span>}
      </div>}
      {p.localIds.map(id => {
        const file = models.find(row => row.id === id);
        return <div key={id} className="flex items-center gap-2 text-xs">
          <span className="break-all">{file ? file.folder+'/'+file.file : '待核对的本机模型'}</span>
          <Button size="sm" type="button" variant="ghost" onClick={() => p.onLocalIds(p.localIds.filter(row => row !== id))}>移除</Button>
        </div>;
      })}
      {stored && <Select aria-label="已登记模型源" value={p.stored?.id ?? ''} onChange={e =>
        p.onStored(sources.find(source => source.id === e.target.value))
      }>
        <option value="">选择已登记的模型源</option>
        {p.stored && !storedListed && <option value={p.stored.id}>{p.stored.name} · 待核对</option>}
        {sources.filter(row => !p.stored || storedListed || row.id !== p.stored.id).map(row =>
          <option value={row.id} key={row.id}>{row.name}</option>)}
      </Select>}
      {p.stored && <div className="flex flex-wrap gap-2 items-center text-xs">
        <Badge tone={p.stored.place && p.stored.place !== 'cloud' ? 'success' : 'neutral'}>
          {PLACE_LABELS[p.stored.place ?? 'cloud']}
        </Badge>
        {p.stored.approxBytes ? <Badge>{size(p.stored.approxBytes)}</Badge> : null}
        {p.stored.precision ? <Badge>{p.stored.precision}</Badge> : null}
        {p.stored.requiresAuth ? <Badge>官方源授权</Badge> : null}
        <Button size="sm" type="button" variant="ghost" onClick={() => p.onStored()}>清除收藏选择</Button>
      </div>}
      {notice && <p role="status" className="text-xs">{notice}</p>}
    </>}
  </details>;
}
