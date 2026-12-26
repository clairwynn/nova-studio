import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowRight, CheckCircle2, Clock, Layers, LayoutGrid, Pause, Play, Plus, RefreshCw, Shield, Sliders, Square, XCircle, Zap,
} from 'lucide-react';
import type { PluginClientHost } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Input, Modal, ProgressBar, Select, Tabs } from '@nova/ui';
import type { GridComparisonRow, QueueItemStatus, WorkflowQueueItem, WorkflowStateSnapshot } from './types.js';

interface DatasetOption { id: string; name: string; fileCount?: number; totalBytes?: number; providerId?: string }
interface DatasetsResponse { ok?: boolean; datasets?: DatasetOption[]; error?: string }

const MAX_GRID = 12;
const STATUS_META: Record<QueueItemStatus, { label: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' }> = {
  queued: { label: '排队中', tone: 'accent' }, waiting_schedule: { label: '定时等待', tone: 'accent' }, dispatching: { label: '派发中', tone: 'accent' }, running: { label: '运行中', tone: 'success' },
  cancelling: { label: '取消中', tone: 'warning' }, relay_pending: { label: '待接力', tone: 'warning' }, paused: { label: '已暂停', tone: 'warning' },
  completed: { label: '已完成', tone: 'success' }, failed: { label: '失败', tone: 'danger' }, cancelled: { label: '已取消', tone: 'neutral' },
};

function parsePositiveList(raw: string, integerOnly: boolean): { values: number[]; error: string | null } {
  const tokens = raw.split(/[,\s，]+/).map((s) => s.trim()).filter(Boolean);
  if (!tokens.length) return { values: [], error: '至少填写 1 项' };
  const values: number[] = [];
  for (const tok of tokens) {
    const n = Number(tok);
    if (!Number.isFinite(n) || n <= 0 || (integerOnly && !Number.isInteger(n))) return { values: [], error: `「${tok}」须为${integerOnly ? '正整数' : '正数'}` };
    values.push(n);
  }
  return { values, error: null };
}

const fmtDuration = (sec?: number | null): string => sec == null || !Number.isFinite(sec) ? '—' : sec < 60 ? `${Math.round(sec)}s` : `${Math.floor(sec / 60)}m${Math.round(sec % 60) ? ` ${Math.round(sec % 60)}s` : ''}`;
const fmtLr = (lr: number | null): string => lr == null || !Number.isFinite(lr) ? '—' : lr < 0.01 ? lr.toExponential().replace(/\.?0+e/, 'e').replace('e+', 'e') : String(lr);
const isSafeImgUrl = (u: string | null | undefined): u is string => Boolean(u && ((u.startsWith('/') && !u.startsWith('//')) || u.startsWith('https://') || u.startsWith('http://')));
const clearInvalidDs = <T extends { datasetId: string }>(list: DatasetOption[]) => (p: T): T => p.datasetId && !list.some((d) => d.id === p.datasetId) ? { ...p, datasetId: '' } : p;

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const [state, setState] = useState<WorkflowStateSnapshot | null>(null);
  const [datasets, setDatasets] = useState<DatasetOption[]>([]); const [datasetsLoaded, setDatasetsLoaded] = useState(false); const [datasetsError, setDatasetsError] = useState<string | null>(null);
  const [tab, setTab] = useState('queue');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const dsReqRef = useRef(0);
  const [addOpen, setAddOpen] = useState(false);
  const [job, setJob] = useState({ title: '', datasetId: '', lr: '1e-4', rank: '16', steps: '1000', relay: false });
  const [grid, setGrid] = useState({ name: 'lora-sweep', datasetId: '', lr: '5e-5, 1e-4, 2e-4', rank: '16, 32', steps: '1000', estCu: '2', relay: false });

  const loadState = useCallback(async () => {
    try { setState(await host.fetchJson<WorkflowStateSnapshot>(`/api/plugins/${pluginId}/state`)); }
    catch (err) { host.toast('error', '读取自动化队列失败', err instanceof Error ? err.message : String(err)); }
  }, [host, pluginId]);

  const loadDatasets = useCallback(async () => {
    const reqId = ++dsReqRef.current;
    try {
      const res = await host.fetchJson<DatasetsResponse>(`/api/plugins/${pluginId}/datasets`);
      if (reqId !== dsReqRef.current) return;
      if (res && res.ok === false) throw new Error(res.error || '读取数据集失败');
      const list = Array.isArray(res?.datasets) ? res.datasets.filter((d) => d && typeof d.id === 'string' && d.id.trim().length > 0) : [];
      setDatasets(list); setDatasetsError(null); setDatasetsLoaded(true);
      setJob(clearInvalidDs(list)); setGrid(clearInvalidDs(list));
    } catch (err) {
      if (reqId !== dsReqRef.current) return;
      setDatasets([]); setDatasetsError(err instanceof Error ? err.message : String(err)); setDatasetsLoaded(true);
      setJob(clearInvalidDs([])); setGrid(clearInvalidDs([]));
    }
  }, [host, pluginId]);

  const loadAll = useCallback(() => { void loadState(); void loadDatasets(); }, [loadState, loadDatasets]);

  useEffect(() => {
    loadAll();
    return host.subscribe((ev) => {
      if (ev.type === 'dataset.changed') { void loadDatasets(); return; }
      if (ev.type === 'plugin.changed') { loadAll(); return; }
      if (ev.type === 'workflow.queue.updated' || ev.type === 'run.updated' || (ev.type === 'settings.changed' && ev.scope === pluginId)) void loadState();
    });
  }, [host, loadAll, loadDatasets, loadState, pluginId]);

  const findDataset = useCallback((id: string): DatasetOption | null => (datasetsError || !id ? null : datasets.find((d) => d.id === id) ?? null), [datasets, datasetsError]);
  const jobDs = findDataset(job.datasetId), gridDs = findDataset(grid.datasetId), engineId = state?.capabilities.trainingEngineIds[0] ?? '';
  const datasetHint = (selectedId: string): string | null =>
    !datasetsLoaded ? '正在加载数据集...' : datasetsError ? '数据集列表读取失败' : !datasets.length ? '暂无可用数据集，请先在数据集插件导入' : !findDataset(selectedId) ? '请选择数据集后再提交' : null;

  const renderDatasetSelect = (value: string, onPick: (v: string) => void) => {
    const hint = datasetHint(value);
    const placeholder = !datasetsLoaded ? '加载中...' : datasetsError ? '数据集读取失败' : !datasets.length ? '暂无可用数据集' : '请选择数据集';
    return (
      <div>
        <label className="text-xs font-medium">数据集</label>
        <Select value={value} disabled={!datasetsLoaded || Boolean(datasetsError) || !datasets.length} onChange={(e) => onPick(e.target.value)}>
          <option value="">{placeholder}</option>
          {datasets.map((d) => <option key={`${d.providerId ?? ''}:${d.id}`} value={d.id}>{d.name}{typeof d.fileCount === 'number' ? ` (${d.fileCount} 文件)` : ''}</option>)}
        </Select>
        {hint ? <div className="text-[11px] mt-1" style={{ color: datasetsError || !datasets.length ? 'var(--nova-red)' : 'var(--nova-amber)' }}>{hint}</div> : null}
      </div>
    );
  };

  const gridEval = useMemo(() => {
    const lr = parsePositiveList(grid.lr, false), rk = parsePositiveList(grid.rank, true), st = parsePositiveList(grid.steps, true);
    const est = Number(grid.estCu), perJobCu = Number.isFinite(est) && est >= 0 ? est : 0;
    const errors: string[] = [];
    if (lr.error) errors.push(`学习率：${lr.error}`); if (lr.values.length > 4) errors.push('学习率最多 4 项');
    if (rk.error) errors.push(`Rank：${rk.error}`); if (rk.values.length > 4) errors.push('Rank 最多 4 项');
    if (st.error) errors.push(`步数：${st.error}`); if (st.values.length > 3) errors.push('步数最多 3 项');
    const total = lr.values.length * rk.values.length * st.values.length;
    if (total > MAX_GRID) errors.push(`总组合数 ${total} 超过硬上限 ${MAX_GRID}，请缩减参数轴`);
    const titles: string[] = [];
    if (!errors.length) {
      let i = 1;
      for (const l of lr.values) for (const r of rk.values) for (const s of st.values) titles.push(`${grid.name.trim() || 'sweep'} #${String(i++).padStart(2, '0')} (lr=${fmtLr(l)}, r=${r}, s=${s})`);
    }
    const estTotal = Number((total * perJobCu).toFixed(2));
    return { lr: lr.values, rk: rk.values, st: st.values, perJobCu, total, estTotal, overBudget: state ? estTotal > state.maxTotalCuBudget : false, errors, titles };
  }, [grid, state]);

  const bestLoss = useMemo(() => {
    const vals = (state?.comparisons ?? []).filter((r) => r.status === 'completed' && typeof r.finalLoss === 'number' && Number.isFinite(r.finalLoss)).map((r) => r.finalLoss as number);
    return vals.length ? Math.min(...vals) : null;
  }, [state]);

  const act = useCallback(async (path: string, body: unknown, okMsg: string): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true; setBusy(true);
    try {
      const res = await host.fetchJson<{ ok?: boolean; error?: string }>(`/api/plugins/${pluginId}${path}`, { method: 'POST', body: JSON.stringify(body) });
      if (res && res.ok === false) { host.toast('warning', '操作未完成', res.error || okMsg); return false; }
      host.toast('success', okMsg); await loadState(); return true;
    } catch (err) {
      host.toast('error', '操作失败', err instanceof Error ? err.message : String(err)); return false;
    } finally { busyRef.current = false; setBusy(false); }
  }, [host, loadState, pluginId]);

  const handleAddSingle = async () => {
    if (!jobDs) { host.toast('warning', datasetHint(job.datasetId) || '请选择有效数据集'); return; }
    const title = job.title.trim(), lr = Number(job.lr), rank = Number(job.rank), steps = Number(job.steps);
    if (!title || !Number.isFinite(lr) || lr <= 0 || !Number.isInteger(rank) || rank <= 0 || !Number.isInteger(steps) || steps <= 0) {
      host.toast('warning', '请填写合法的任务标题、LR、Rank 与步数'); return;
    }
    const payload: Record<string, unknown> = { datasetId: jobDs.id, learningRate: lr, loraRank: rank, steps, ...(jobDs.providerId ? { datasetProviderId: jobDs.providerId } : {}), ...(engineId ? { engineId } : {}) };
    if (await act('/queue', { kind: 'train_single', title, payload, autoRelayOnDisconnect: job.relay, notifyOnFinish: true }, '已加入队列')) {
      setAddOpen(false); setJob((p) => ({ ...p, title: '' }));
    }
  };

  const handleGridSubmit = async () => {
    if (gridEval.errors.length) return;
    if (!gridDs) { host.toast('warning', datasetHint(grid.datasetId) || '请选择有效数据集'); return; }
    const name = grid.name.trim() || 'lora-sweep';
    const baseJobSpec: Record<string, unknown> = { title: name, datasetId: gridDs.id, ...(gridDs.providerId ? { datasetProviderId: gridDs.providerId } : {}), ...(engineId ? { engineId } : {}) };
    if (await act('/grid-enqueue', {
      batchName: name, baseJobSpec, axes: { learningRates: gridEval.lr, loraRanks: gridEval.rk, stepsList: gridEval.st },
      maxCombinations: MAX_GRID, estimatedCuPerJob: gridEval.perJobCu, autoRelayOnDisconnect: grid.relay, notifyOnFinish: true,
    }, `已创建 ${gridEval.total} 组网格任务`)) setTab('queue');
  };

  const counts = state?.counts ?? { running: 0, queued: 0, paused: 0, completed: 0, failed: 0, cancelled: 0, total: 0 };
  const budgetPct = state && state.maxTotalCuBudget > 0 ? Math.min(100, (state.totalSpentCu / state.maxTotalCuBudget) * 100) : 0;

  return (
    <div className="max-w-6xl mx-auto px-7 py-7 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="text-[22px] font-semibold tracking-tight flex items-center gap-2"><Zap className="w-5 h-5" style={{ color: 'var(--nova-accent)' }} />自动化</h1>
          <Badge tone={counts.running > 0 ? 'success' : 'neutral'} className="tabular-nums">运行中 {counts.running}</Badge>
          <Badge tone={counts.queued > 0 ? 'accent' : 'neutral'} className="tabular-nums">排队中 {counts.queued}</Badge>
          <Badge tone={counts.completed > 0 ? 'success' : 'neutral'} className="tabular-nums">已完成 {counts.completed}</Badge>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" onClick={loadAll}><RefreshCw className="w-3.5 h-3.5" />刷新</Button>
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => void act('/notify-test', {}, '通知测试已发送')}><Shield className="w-3.5 h-3.5" />通知测试</Button>
          <Button variant="secondary" size="sm" onClick={() => { void loadDatasets(); setAddOpen(true); }}><Plus className="w-3.5 h-3.5" />入队</Button>
          <Button variant={state?.paused ? 'primary' : 'secondary'} size="sm" disabled={busy || !state} onClick={() => void act(state?.paused ? '/resume' : '/pause', state?.paused ? { resetCircuitBreaker: state.circuitBreaker.tripped } : { reason: '用户手动暂停' }, state?.paused ? '队列已恢复' : '队列已暂停')}>
            {state?.paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}{state?.paused ? '恢复队列' : '暂停队列'}
          </Button>
        </div>
      </div>

      {state?.circuitBreaker.tripped ? (
        <Card style={{ borderColor: 'var(--nova-red)' }}><CardContent className="py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs font-medium" style={{ color: 'var(--nova-red)' }}><AlertTriangle className="w-4 h-4 shrink-0" />熔断已触发：{state.circuitBreaker.reason || '连续快速失败'}</div>
          <Button size="sm" variant="danger" disabled={busy} onClick={() => void act('/resume', { resetCircuitBreaker: true }, '已解除熔断并恢复')}>解除熔断并恢复</Button>
        </CardContent></Card>
      ) : null}

      {state && (!state.capabilities.trainingAvailable || !state.capabilities.computeAvailable || state.paused) ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {state.paused && !state.circuitBreaker.tripped ? <Badge tone="warning"><Pause className="w-3 h-3" />{state.pauseReason || '队列暂停中'}</Badge> : null}
          {!state.capabilities.trainingAvailable ? <Badge tone="warning"><AlertTriangle className="w-3 h-3" />{state.capabilities.trainingNote || '等待炼丹插件启用'}</Badge> : null}
          {!state.capabilities.computeAvailable ? <Badge tone="neutral"><Clock className="w-3 h-3" />{state.capabilities.computeNote || '未启用算力池插件'}</Badge> : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={tab} onChange={setTab} options={[{ value: 'queue', label: '队列' }, { value: 'grid', label: '网格实验' }, { value: 'compare', label: '对比矩阵' }]} />
        {state ? <div className="flex items-center gap-3 min-w-[220px] text-xs tabular-nums" style={{ color: 'var(--nova-text-secondary)' }}><span>CU {state.totalSpentCu.toFixed(1)} / {state.maxTotalCuBudget}</span><ProgressBar value={budgetPct} className="w-28" /></div> : null}
      </div>

      {tab === 'queue' ? ((state?.items.length ?? 0) === 0 ? (
        <Card elevated><EmptyState title="暂无队列任务" description="点击「入队」或切换至「网格实验」批量创建任务。" /></Card>
      ) : (
        <div className="space-y-2.5">
          {(state?.items ?? []).map((item: WorkflowQueueItem) => {
            const meta = STATUS_META[item.status], done = item.status === 'completed' || item.status === 'failed' || item.status === 'cancelled';
            return (
              <Card key={item.id} elevated><CardContent className="py-3.5 flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-semibold truncate">{item.title}</span><Badge tone={meta.tone}>{meta.label}</Badge>
                    {item.batchId ? <Badge tone="neutral"><Layers className="w-3 h-3" />批次</Badge> : null}
                    {item.relayCount > 0 ? <Badge tone="warning" className="tabular-nums">接力 {item.relayCount}/{item.maxAutoRelays}</Badge> : null}
                  </div>
                  <div className="text-[11px] tabular-nums flex flex-wrap gap-3" style={{ color: 'var(--nova-text-muted)' }}>
                    <span>预计 {item.estimatedCu} CU · 已耗 {item.spentCu} CU</span>
                    {item.scheduleAt ? <span>定时 {new Date(item.scheduleAt).toLocaleString()}</span> : null}
                    {item.blockedReason ? <span style={{ color: 'var(--nova-amber)' }}>{item.blockedReason}</span> : null}
                    {item.lastError ? <span style={{ color: 'var(--nova-red)' }}>{item.lastError}</span> : null}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  {!done && item.status !== 'running' && item.status !== 'dispatching' && item.status !== 'cancelling' ? <Button size="sm" variant="secondary" disabled={busy} onClick={() => void act(`/queue/${encodeURIComponent(item.id)}/prioritize`, {}, '已置顶')}><ArrowRight className="w-3.5 h-3.5" />置顶</Button> : null}
                  {!done ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(`/queue/${encodeURIComponent(item.id)}/cancel`, { reason: '用户取消' }, '已取消')}><Square className="w-3.5 h-3.5" />取消</Button> : null}
                </div>
              </CardContent></Card>
            );
          })}
        </div>
      )) : tab === 'grid' ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <Card elevated>
            <CardHeader><CardTitle className="flex items-center gap-2"><Sliders className="w-4 h-4" />参数轴配置</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <div><label className="text-xs font-medium">批次名称</label><Input value={grid.name} onChange={(e) => setGrid((p) => ({ ...p, name: e.target.value }))} /></div>
              {renderDatasetSelect(grid.datasetId, (datasetId) => setGrid((p) => ({ ...p, datasetId })))}
              <div><label className="text-xs font-medium">学习率 (≤4 项，逗号分隔)</label><Input value={grid.lr} onChange={(e) => setGrid((p) => ({ ...p, lr: e.target.value }))} /></div>
              <div><label className="text-xs font-medium">LoRA Rank (≤4 项，逗号分隔)</label><Input value={grid.rank} onChange={(e) => setGrid((p) => ({ ...p, rank: e.target.value }))} /></div>
              <div><label className="text-xs font-medium">训练步数 (≤3 项，逗号分隔)</label><Input value={grid.steps} onChange={(e) => setGrid((p) => ({ ...p, steps: e.target.value }))} /></div>
              <div><label className="text-xs font-medium">单任务预计 CU</label><Input type="number" min="0" step="0.5" value={grid.estCu} onChange={(e) => setGrid((p) => ({ ...p, estCu: e.target.value }))} /></div>
              <label className="inline-flex items-center gap-2 text-xs cursor-pointer"><input type="checkbox" checked={grid.relay} onChange={(e) => setGrid((p) => ({ ...p, relay: e.target.checked }))} />掉卡自动接力续训（上限 3 次）</label>
              <div className="flex justify-end"><Button variant="primary" disabled={busy || gridEval.errors.length > 0 || !gridDs} onClick={() => void handleGridSubmit()}>加入队列 ({gridEval.total}/{MAX_GRID})</Button></div>
            </CardContent>
          </Card>
          <Card elevated>
            <CardHeader><CardTitle className="flex items-center gap-2"><LayoutGrid className="w-4 h-4" />实时预览</CardTitle><Badge tone={gridEval.errors.length ? 'danger' : 'accent'} className="tabular-nums">{gridEval.total} / {MAX_GRID} 组</Badge></CardHeader>
            <CardContent className="space-y-2.5 text-xs">
              {gridEval.errors.map((err) => <div key={err} className="flex items-center gap-1.5 font-medium" style={{ color: 'var(--nova-red)' }}><XCircle className="w-3.5 h-3.5 shrink-0" />{err}</div>)}
              {!gridEval.errors.length ? <>
                <div className="tabular-nums" style={{ color: gridEval.overBudget ? 'var(--nova-amber)' : 'var(--nova-text-secondary)' }}>预计总消耗：{gridEval.estTotal} CU{gridEval.overBudget ? '（超过当前预算上限）' : ''}</div>
                <div className="space-y-1 max-h-64 overflow-y-auto">{gridEval.titles.map((t) => <div key={t} className="px-2.5 py-1.5 rounded-lg font-mono text-[11px]" style={{ background: 'var(--nova-surface)' }}>{t}</div>)}</div>
              </> : null}
            </CardContent>
          </Card>
        </div>
      ) : (state?.comparisons.length ?? 0) === 0 ? (
        <Card elevated><EmptyState title="暂无对比结果" description="网格实验运行后将自动汇总 LR / Rank / 最终 Loss / 耗时 / 采样。" /></Card>
      ) : (
        <Card elevated><CardContent className="overflow-x-auto"><table className="w-full text-xs text-left">
          <thead><tr style={{ color: 'var(--nova-text-muted)', borderBottom: '1px solid var(--nova-border)' }}>
            <th className="py-2 pr-3">任务</th><th className="py-2 px-2">LR</th><th className="py-2 px-2">Rank</th><th className="py-2 px-2">最终 Loss</th><th className="py-2 px-2">耗时</th><th className="py-2 px-2">状态</th><th className="py-2 pl-2">采样</th>
          </tr></thead>
          <tbody>{(state?.comparisons ?? []).map((row: GridComparisonRow) => {
            const isBest = bestLoss !== null && row.finalLoss === bestLoss && row.status === 'completed';
            return (
              <tr key={row.queueId} style={{ borderBottom: '1px solid var(--nova-border)' }}>
                <td className="py-2.5 pr-3 font-medium">{row.title}</td>
                <td className="py-2.5 px-2 tabular-nums">{fmtLr(row.learningRate)}</td>
                <td className="py-2.5 px-2 tabular-nums">{row.loraRank ?? '—'}</td>
                <td className="py-2.5 px-2 tabular-nums">{row.finalLoss != null ? row.finalLoss.toFixed(4) : '—'}{isBest ? <CheckCircle2 className="w-3.5 h-3.5 inline ml-1" style={{ color: 'var(--nova-green)' }} /> : null}</td>
                <td className="py-2.5 px-2 tabular-nums">{fmtDuration(row.durationSec)}</td>
                <td className="py-2.5 px-2"><Badge tone={STATUS_META[row.status].tone}>{STATUS_META[row.status].label}</Badge>{row.diagnosticCode ? <div className="mt-1 text-[11px]" style={{ color: 'var(--nova-text-muted)' }}>诊断 {row.diagnosticCode}</div> : null}</td>
                <td className="py-2.5 pl-2">{isSafeImgUrl(row.samplePreviewUrl) ? <img src={row.samplePreviewUrl} alt={row.title} className="w-10 h-10 rounded-lg object-cover" /> : '—'}</td>
              </tr>
            );
          })}</tbody>
        </table></CardContent></Card>
      )}

      <Modal open={addOpen} title="新增排队任务" onClose={() => setAddOpen(false)}>
        <div className="space-y-3">
          <div><label className="text-xs font-medium">任务标题</label><Input value={job.title} onChange={(e) => setJob((p) => ({ ...p, title: e.target.value }))} placeholder="anima_run_v1" /></div>
          {renderDatasetSelect(job.datasetId, (datasetId) => setJob((p) => ({ ...p, datasetId })))}
          <div className="grid grid-cols-3 gap-2">
            <div><label className="text-xs font-medium">LR</label><Input value={job.lr} onChange={(e) => setJob((p) => ({ ...p, lr: e.target.value }))} /></div>
            <div><label className="text-xs font-medium">Rank</label><Input value={job.rank} onChange={(e) => setJob((p) => ({ ...p, rank: e.target.value }))} /></div>
            <div><label className="text-xs font-medium">步数</label><Input value={job.steps} onChange={(e) => setJob((p) => ({ ...p, steps: e.target.value }))} /></div>
          </div>
          <label className="inline-flex items-center gap-2 text-xs cursor-pointer"><input type="checkbox" checked={job.relay} onChange={(e) => setJob((p) => ({ ...p, relay: e.target.checked }))} />掉卡自动接力续训</label>
          <div className="flex justify-end gap-2"><Button variant="secondary" onClick={() => setAddOpen(false)}>取消</Button><Button variant="primary" disabled={busy || !job.title.trim() || !jobDs} onClick={() => void handleAddSingle()}>确认入队</Button></div>
        </div>
      </Modal>
    </div>
  );
};

export default { Page };
