import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, SlidersHorizontal, RefreshCw, Sparkles, Images } from 'lucide-react';
import type {
  PluginGroup, RunEventRecord, RunRecord,
} from '@stelaxis/plugin-sdk';
import {
  Badge, Button, Card, EmptyState, InspectorDrawer, MetricCard, MetricSparkline, Skeleton, StatusDot, TerminalLog,
} from '@stelaxis/ui';
import { LegacyHistory } from '../components/LegacyHistory.js';
import { apiFetch } from '../lib/api.js';
import {
  isActiveRunStatus, resolveMainTracks, resolveLibraryEntry, resolvePluginGroupsWithFallback, summarizeDescription,
  type CoreCapabilitiesSummary, type MainTrackEntry,
} from '../lib/hostDiscovery.js';

import type { DashboardPageProps } from './hostPageProps.js';
export type { DashboardPageProps } from './hostPageProps.js';

type DotTone = 'active' | 'warning' | 'error' | 'idle';
type BadgeTone = 'success' | 'warning' | 'danger' | 'neutral';

const SUB: React.CSSProperties = { color: 'var(--stelaxis-text-secondary)' };
const ERR: React.CSSProperties = { color: 'var(--stelaxis-red)' };
const BD = '1px solid var(--stelaxis-border)';
const BOX: React.CSSProperties = { background: 'var(--stelaxis-surface)', border: BD };
const FIX = 'shrink-0 whitespace-nowrap';
const ROW = 'flex items-center justify-between gap-3 min-w-0';
const FAIL = '加载失败';
const LOAD = '加载中...';

const TRACK_UI: Record<MainTrackEntry['status'] | 1 | 2, readonly [DotTone, BadgeTone, string, string?]> = {
  active: ['active', 'success', '已就绪'],
  hidden: ['idle', 'neutral', '已隐藏'],
  'no-nav': ['warning', 'warning', '无入口'],
  disabled: ['idle', 'warning', '未启用', '前往启用'],
  error: ['error', 'danger', '激活异常', '前往排障'],
  missing: ['idle', 'neutral', '未安装', '前往安装'],
  1: ['idle', 'neutral', LOAD, LOAD],
  2: ['error', 'danger', FAIL, '重试'],
};

const stText = (st: number, ok: string) => (st > 1 ? FAIL : st ? LOAD : ok);
const stDot = (st: number, ok: unknown, err?: unknown): DotTone => (st > 1 ? 'error' : st ? 'idle' : ok ? 'active' : err ? 'error' : 'idle');
const qSt = (q: { isError: boolean; data: unknown }) => (q.isError ? 2 : q.data === undefined ? 1 : 0);
const runTones = (s: RunRecord['status']) =>
  TRACK_UI[s === 'completed' ? 'active' : s === 'failed' ? 'error' : isActiveRunStatus(s) ? 'no-nav' : 'hidden'];
const RUN_STATUS: Record<RunRecord['status'], string> = {
  idle: '待运行', preflight: '检查中', downloading: '下载中', grabbing: '分配算力',
  mounting: '挂载中', awaiting_auth: '等待授权', uploading: '上传中', installing: '安装中',
  running: '运行中', paused: '已暂停', finishing: '收尾中', cancelling: '停止中', completed: '已完成', stopped: '已停止', failed: '失败',
};
const runStatusLabel = (status: RunRecord['status']) => Object.hasOwn(RUN_STATUS, status) ? RUN_STATUS[status] : '状态未知';
const runKindLabel = (kind: RunRecord['kind']) => kind === 'train' ? '训练' : kind === 'comfyui' ? 'ComfyUI' : '插件任务';
const runSummary = ({ metrics, status }: RunRecord) => {
  const message = metrics.message?.trim();
  return message && !Object.hasOwn(RUN_STATUS, message.toLowerCase()) && message !== runStatusLabel(status) ? message : undefined;
};
const short18 = (s: string) => summarizeDescription(s, 18).short;
const stateBox = (err: boolean, retry: () => void) => (
  <div className="p-4">{err ? <div role="alert" className="flex flex-wrap items-center justify-between gap-3 text-sm" style={ERR}>
    {FAIL}<Button type="button" size="sm" onClick={retry}>重试</Button>
  </div> : <Skeleton lines={3} label="正在加载任务" />}</div>
);
const useApi = <T,>(queryKey: readonly unknown[], path: string, enabled = true) =>
  useQuery({ queryKey, enabled, queryFn: ({ signal }: { signal?: AbortSignal } = {}) => apiFetch<T>(`/api/core/${path}`, { signal }) });

type BusinessMetric = 'balanceCu' | 'cachedBytes' | 'queuedCount';
type DashboardBusiness = Partial<Record<BusinessMetric, number | null>> & { stale?: readonly BusinessMetric[] };

const metricValue = (value: number | null | undefined) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const formatBytes = (bytes: number) => {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const unit = bytes > 0 ? Math.min(units.length - 1, Math.max(0, Math.floor(Math.log(bytes) / Math.log(1024)))) : 0;
  return `${+(bytes / 1024 ** unit).toFixed(1)} ${units[unit]}`;
};

export const DashboardPage: React.FC<DashboardPageProps> = ({
  plugins, groups, navigation, pluginsLoading, pluginsError, onRetryPlugins, environment,
}) => {
  const navigate = useNavigate();
  const [inspectRunId, setInspectRunId] = useState<string | null>(null);

  const healthQuery = useApi<{ runsActive: number }>(['runs', 'health'], 'health');
  const runsQuery = useApi<{ runs: RunRecord[]; active?: Pick<RunRecord,'id'|'title'|'kind'|'status'>[] }>(['runs'], 'runs?limit=5&includeActive=1');
  const capQuery = useApi<CoreCapabilitiesSummary>(['capabilities'], 'capabilities');
  const detailQuery = useApi<{ run: RunRecord; logs: RunEventRecord[] }>(
    ['run-detail', inspectRunId],
    `runs/${encodeURIComponent(inspectRunId || '')}`,
    Boolean(inspectRunId),
  );

  const retiredIds = new Set(plugins.filter((p) => !p.enabled || p.status !== 'active').map((p) => p.manifest.id));
  const hasPort = (ports: readonly { id: string }[] | undefined, fallback?: boolean) =>
    ports ? ports.some((port) => !retiredIds.has(port.id)) : fallback === true;
  const hasCompute = hasPort(capQuery.data?.computeProviders);
  const hasStorage = hasPort(capQuery.data?.storageProviders, capQuery.data?.hasStorageProvider);
  const hasWorkflow = hasPort(capQuery.data?.workflowPorts, capQuery.data?.hasWorkflowPort);
  const hasBusiness = hasCompute || hasStorage || hasWorkflow;
  const business = useApi<DashboardBusiness>(['dashboard-business'], 'dashboard', hasBusiness);
  const refresh = () => {
    void healthQuery.refetch();
    void runsQuery.refetch();
    void capQuery.refetch();
    if (hasBusiness) void business.refetch();
    onRetryPlugins?.();
  };

  const hd = healthQuery.data;
  const globalActive = hd && !healthQuery.isError && Number.isSafeInteger(hd.runsActive) && hd.runsActive >= 0 ? hd.runsActive : null;
  const hSt = qSt(healthQuery) || (globalActive === null ? 2 : 0);
  const cap = capQuery.data;
  const cSt = qSt(capQuery);
  const rSt = qSt(runsQuery);
  const pSt = pluginsError ? 2 : pluginsLoading ? 1 : 0;

  const runs = runsQuery.data?.runs.slice(0, 5) ?? [];
  const activeRuns = runsQuery.data?.active ?? runs.filter((r) => isActiveRunStatus(r.status));
  const activeCount = plugins.filter((p) => p.status === 'active').length;
  const errorCount = plugins.filter((p) => p.status === 'error').length;
  const resolvedGroups = resolvePluginGroupsWithFallback(plugins, groups);
  const tracks = resolveMainTracks(plugins, groups, navigation, cap);
  const { datasets, dataNav } = resolveLibraryEntry(plugins, navigation);
  const library: Omit<MainTrackEntry, 'id' | 'title'> & { id: 'dataset'; title: '数据集' } = {
    id:'dataset', title:'数据集', subtitle:dataNav ? '浏览素材，管理标注' : datasets ? '数据集暂不可用' : '未安装数据集插件',
    available:!!dataNav, status:dataNav ? 'active' : datasets?.status === 'error' ? 'error' : datasets ? 'disabled' : 'missing',
    navPath:dataNav?.path ?? null, fallbackPath:'/plugins?group=training', lastError:datasets?.lastError,
  };
  const te = (cap?.trainingEngines ?? []).filter((engine) => !retiredIds.has(engine.id));
  const businessData = hasBusiness ? business.data : undefined;
  const bLoading = hasBusiness && business.isPending && !business.isError && businessData === undefined;
  const balance = metricValue(businessData?.balanceCu);
  const cache = metricValue(businessData?.cachedBytes);
  const queue = metricValue(businessData?.queuedCount);
  const stale = (key: BusinessMetric) => businessData?.stale?.includes(key) === true;
  const groupErr = (id: PluginGroup) => resolvedGroups.some((g) => g.id === id && g.plugins.some((p) => p.status === 'error'));

  const card = (label: string, st: number, value: string | number, hint: string, ok: unknown, err?: unknown) => (
    <MetricCard key={label} label={label} value={st ? '—' : value} hint={stText(st, hint)} dot={stDot(st, ok, err)} />
  );
  const pill = (group: PluginGroup, label: string, present: boolean, value: string | null, key: BusinessMetric) => {
    const err = groupErr(group);
    if (!cSt && !present && !err) return null;
    const previous = !cSt && value !== null && stale(key);
    return (
      <button key={group} type="button" onClick={() => navigate(`/plugins?group=${group}`)} style={BOX} className="flex items-center gap-1.5 min-h-7 px-2.5 rounded-full text-xs cursor-pointer">
        <StatusDot tone={previous ? 'warning' : bLoading ? 'idle' : stDot(cSt, value !== null, err)} />
        <span style={SUB}>{label}</span>
        <span className="font-medium tabular-nums">{stText(cSt, value ?? (bLoading ? '—' : err ? '异常' : '未知'))}</span>
        {previous && <span style={SUB}>上次记录</span>}
      </button>
    );
  };

  const runPrefix = globalActive && globalActive > activeRuns.length ? `全局 ${globalActive}` : activeRuns.length || '';
  const dd = detailQuery.data;
  const dr = dd && dd.run;
  const dm = dr && dr.metrics;

  return (
    <div className="max-w-6xl min-w-0 mx-auto p-4 space-y-4">
      {hasBusiness && business.isError && (
        <p role="status" className="text-xs text-[var(--stelaxis-amber)]">
          {businessData ? '刷新失败，正在显示上次记录' : '暂时无法读取算力、缓存和队列'}
          <button className="ml-2 underline" onClick={() => void business.refetch()}>重新加载</button>
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">总控台</h1>
        <Button size="sm" onClick={refresh}><RefreshCw className="w-4 h-4" />刷新</Button>
      </div>

      {globalActive !== null && globalActive > 0 && <Card elevated className="p-4 space-y-2">
        <h2 className="text-sm font-semibold">正在运行 · {globalActive}</h2>
        {activeRuns.map((run) => <button key={run.id} className="w-full flex items-center gap-3 text-left py-1 cursor-pointer"
          onClick={() => setInspectRunId(run.id)}><StatusDot tone="active" /><span className="flex-1 truncate">{run.title}</span>
          <span className="text-xs" style={SUB}>{runStatusLabel(run.status)}</span><ArrowRight className="w-4 h-4" /></button>)}
        {rSt ? stateBox(rSt > 1, () => { void runsQuery.refetch(); }) : null}
      </Card>}
      {environment}
      <section className="space-y-3" aria-label="主线入口">
        <div className="grid md:grid-cols-3 gap-3">
          {[tracks[0]!, library, tracks[1]!].map((track) => {
            const [dot, badge, label, cta] = TRACK_UI[pSt || track.status];
            const isTrain = track.id === 'training';
            const Icon = isTrain ? SlidersHorizontal : track.id === 'dataset' ? Images : Sparkles;
            const ready = !pSt && track.available && Boolean(track.navPath);
            const pending = ready && track.id !== 'dataset' && hasCompute && balance === null;
            const rawSub = pending ? '云端可用额度待确认' : pSt > 1 ? (pluginsError || FAIL) : pSt ? LOAD : ready ? stText(cSt, track.subtitle) : (track.lastError || track.subtitle);
            return (
              <Card key={track.id} elevated className="p-4 space-y-3 min-w-0">
                <div className={ROW}>
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0"
                      style={ready ? { background: 'var(--stelaxis-accent-soft)', color: 'var(--stelaxis-accent)' }
                        : { background: 'var(--stelaxis-surface-hover)', color: 'var(--stelaxis-text-secondary)' }}>
                      <Icon className="w-4 h-4" />
                    </span>
                    <span className="text-sm font-semibold truncate">{track.title}</span>
                  </div>
                  <Badge tone={pending?'neutral':badge} className={FIX}><StatusDot tone={pending?'idle':dot} />{pending?'插件已启用':label}</Badge>
                </div>
                <div className={ROW}>
                  <p className="text-xs [overflow-wrap:anywhere] min-w-0 flex-1" style={dot === 'error' || (ready && cSt > 1) ? ERR : SUB}>
                    {rawSub || (pSt > 1 ? FAIL : '')}
                  </p>
                  <Button variant={ready ? 'primary' : undefined} size="sm" disabled={pSt === 1}
                    onClick={pSt > 1 ? refresh : () => !pSt && navigate(ready ? track.navPath! : track.fallbackPath)}>
                    {ready ? (isTrain ? '进入训练' : track.id === 'dataset' ? '打开数据集' : '进入 ComfyUI') : (cta || '查看插件')}{!pSt && <ArrowRight className="w-4 h-4" />}
                  </Button>
                </div>
              </Card>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {pill('compute', '算力', hasCompute, balance === null ? null : balance + ' CU', 'balanceCu')}
          {pill('storage', '缓存', hasStorage, cache === null ? null : formatBytes(cache), 'cachedBytes')}
          {pill('automation', '队列', hasWorkflow, queue === null ? null : `${queue} 排队`, 'queuedCount')}
          <details className="ml-auto open:w-full">
            <summary className="w-fit text-xs cursor-pointer" style={SUB}>运行详情</summary>
            <div className="mt-3 grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {card('活跃任务', hSt, globalActive || 0, globalActive ? ((activeRuns[0] && short18(activeRuns[0].title)) || `${globalActive} 运行中`) : '暂无活跃任务', globalActive)}
              {(cSt > 0 || hasCompute || groupErr('compute')) && card(
                '算力池', cSt || (bLoading ? 1 : 0), balance === null ? '未知' : `${balance} CU`, groupErr('compute') ? '激活异常' : balance !== null && stale('balanceCu') ? '上次记录' : '可用额度', balance !== null, groupErr('compute'),
              )}
              {(cSt > 0 || te.length > 0) && card('训练引擎', cSt, te.length, te.map((engine) => engine.displayName).join(' · '), te.length)}
              {card('已启用插件', pSt, `${activeCount} / ${plugins.length}`, errorCount ? `${errorCount} 异常` : activeCount ? '已就绪' : '未启用', !errorCount && activeCount, errorCount)}
            </div>
          </details>
        </div>
      </section>

      <Card elevated className="overflow-hidden">
        <div style={{ borderBottom: BD }} className={`${ROW} px-4 py-3`}>
          <div className="flex items-center gap-3"><h3 className="text-sm font-semibold">最近任务</h3><LegacyHistory /></div>
          <span className="text-xs tabular-nums shrink-0" style={rSt > 1 ? ERR : SUB}>
            {stText(rSt, `${runPrefix ? `${runPrefix} 运行中 · ` : ''}最近 ${runs.length} 条`)}
          </span>
        </div>
        {rSt ? stateBox(rSt > 1, () => { void runsQuery.refetch(); }) : !runs.length ? <EmptyState title="暂无运行记录" /> : runs.map((run, i) => {
          const m = run.metrics;
          const summary = runSummary(run);
          return (
            <button key={run.id} type="button" onClick={() => setInspectRunId(run.id)}
              style={i ? { borderTop: BD } : undefined}
              className={`${ROW} w-full text-left px-4 py-3 hover:bg-[var(--stelaxis-surface-hover)] cursor-pointer`}>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <StatusDot tone={runTones(run.status)[0]} pulse={isActiveRunStatus(run.status)} />
                  <span className="text-xs font-medium min-w-0 [overflow-wrap:anywhere]">{run.title}</span>
                  <Badge className={FIX}>{runKindLabel(run.kind)}</Badge>
                  {run.session && run.session.hardware && <Badge tone="accent" className={FIX}>{run.session.hardware}</Badge>}
                </div>
                <div className="text-xs [overflow-wrap:anywhere] tabular-nums" style={SUB}>
                  {runStatusLabel(run.status)}{summary ? ` · ${summary}` : ''}{m.totalSteps ? ` · ${m.step || 0}/${m.totalSteps}` : ''}
                </div>
              </div>
              <div className="shrink-0 text-xs tabular-nums" style={SUB}>
                {run.startedAt ? new Date(run.startedAt).toLocaleString() : '—'}
              </div>
            </button>
          );
        })}
      </Card>

      <InspectorDrawer open={Boolean(inspectRunId)} title={(dr && dr.title) || '任务详情'} subtitle={dr && dr.id} onClose={() => setInspectRunId(null)}>
        {detailQuery.isLoading ? stateBox(false, () => {}) : detailQuery.isError ? stateBox(true, () => { void detailQuery.refetch(); }) : dr && dm && [
          <div key="b" className="flex flex-wrap items-center gap-2">
            <Badge tone={runTones(dr.status)[1]}>{runStatusLabel(dr.status)}</Badge>
            <Badge tone="accent">{runKindLabel(dr.kind)}</Badge>
            {dr.session && dr.session.name && <Badge>{dr.session.name}</Badge>}
          </div>,
          <div key="m" style={BOX} className="rounded-xl p-3 text-xs space-y-1">
            <div>{runSummary(dr) || '无摘要'}</div>
            {[dm.localOutputPath, dm.driveOutputPath].map((v, i) =>
              v && <div key={i} className="text-[11px] break-all" style={SUB}>{i ? '云端' : '本机'}产物：{v}</div>,
            )}
          </div>,
          dm.lossHistory && dm.lossHistory.length > 0 && <MetricSparkline key="s" points={dm.lossHistory.map((p) => ({ x: p.step, y: p.loss }))} />,
          <TerminalLog key="l" lines={dd!.logs} />,
        ]}
      </InspectorDrawer>
    </div>
  );
};
