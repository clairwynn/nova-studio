import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Puzzle, Play, RefreshCw } from 'lucide-react';
import type { PluginDescriptor, RunEventRecord, RunRecord } from '@nova/plugin-sdk';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  InspectorDrawer,
  MetricCard,
  StatusDot,
  TerminalLog,
} from '@nova/ui';
import { apiFetch } from '../lib/api.js';

const ACTIVE_SET = new Set([
  'grabbing',
  'mounting',
  'awaiting_auth',
  'uploading',
  'installing',
  'running',
  'finishing',
  'cancelling',
]);

export const DashboardPage: React.FC<{ plugins: PluginDescriptor[] }> = ({ plugins }) => {
  const navigate = useNavigate();
  const [inspectRunId, setInspectRunId] = useState<string | null>(null);

  const runsQuery = useQuery({
    queryKey: ['runs'],
    queryFn: () => apiFetch<{ runs: RunRecord[] }>('/api/core/runs?limit=20'),
  });
  const capQuery = useQuery({
    queryKey: ['capabilities'],
    queryFn: () =>
      apiFetch<{
        computeProviders: { id: string; displayName: string }[];
        trainingEngines: { id: string; displayName: string }[];
        hasDatasetProvider: boolean;
      }>('/api/core/capabilities'),
  });
  const detailQuery = useQuery({
    queryKey: ['run-detail', inspectRunId],
    enabled: Boolean(inspectRunId),
    queryFn: () => apiFetch<{ run: RunRecord; logs: RunEventRecord[] }>(`/api/core/runs/${encodeURIComponent(inspectRunId!)}`),
  });

  const runs = runsQuery.data?.runs ?? [];
  const activeRuns = runs.filter((r) => ACTIVE_SET.has(r.status));
  const activePlugins = plugins.filter((p) => p.status === 'active');
  const quickNavModules = activePlugins.flatMap((p) =>
    p.manifest.contributes.navItems.map((nav) => ({ plugin: p, nav })),
  );
  const primaryWorkload =
    quickNavModules.find((m) => m.plugin.manifest.category === 'workload') ?? quickNavModules[0] ?? null;

  return (
    <div className="max-w-6xl mx-auto px-7 py-7 space-y-7">
      <div className="flex items-end justify-between gap-4">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">工作室总控台</h1>
          <p className="text-[13px] mt-1" style={{ color: 'var(--nova-text-secondary)' }}>
            纯云端算力编排与动态热插拔插件工作台 · 按 <kbd className="font-mono text-xs">Ctrl+K</kbd> 随时唤起命令面板
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" onClick={() => runsQuery.refetch()}>
            <RefreshCw className="w-3.5 h-3.5" />
            刷新
          </Button>
          {primaryWorkload ? (
            <Button variant="primary" onClick={() => navigate(primaryWorkload.nav.path)}>
              <Play className="w-3.5 h-3.5" />
              进入{primaryWorkload.nav.label}
            </Button>
          ) : (
            <Button variant="primary" onClick={() => navigate('/plugins')}>
              <Puzzle className="w-3.5 h-3.5" />
              前往插件中心
            </Button>
          )}
        </div>
      </div>

      {/* Key Metrics */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <MetricCard
          label="活跃云端任务"
          value={activeRuns.length}
          hint={activeRuns.length > 0 ? activeRuns[0]!.title : '当前无运行中云端任务'}
          dot={activeRuns.length > 0 ? 'active' : 'idle'}
        />
        <MetricCard
          label="已激活插件"
          value={`${activePlugins.length} / ${plugins.length}`}
          hint={activePlugins.length > 0 ? '支持运行时动态热启停与重载' : '可前往插件中心安装或启用插件'}
          dot={activePlugins.length > 0 ? 'active' : 'idle'}
        />
        <MetricCard
          label="可用训练引擎"
          value={capQuery.data?.trainingEngines.length ?? 0}
          hint={(capQuery.data?.trainingEngines.map((e) => e.displayName).join(' · ')) || '暂无训练器引擎'}
        />
        <MetricCard
          label="算力提供器"
          value={capQuery.data?.computeProviders.length ?? 0}
          hint={(capQuery.data?.computeProviders.map((c) => c.displayName).join(' · ')) || '尚未启用算力插件'}
        />
      </div>

      {/* Quick Launch Workspace Modules */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-[14px] font-semibold">快捷工作模块</h2>
          <Button variant="ghost" size="sm" onClick={() => navigate('/plugins')}>
            管理插件
            <ArrowRight className="w-3.5 h-3.5" />
          </Button>
        </div>
        {quickNavModules.length === 0 ? (
          <Card elevated>
            <EmptyState
              title="当前尚未启用任何带工作台页面的插件"
              description="Nova Studio 采用零硬编码微内核架构，你可以在插件中心一键启用内置插件，或从本地目录 / .zip 热安装第三方扩展。"
              action={
                <Button variant="primary" onClick={() => navigate('/plugins')}>
                  <Puzzle className="w-3.5 h-3.5" />
                  前往插件中心安装或启用
                </Button>
              }
            />
          </Card>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3.5">
            {quickNavModules.map(({ plugin: p, nav }) => (
              <button
                key={`${p.manifest.id}-${nav.id}`}
                type="button"
                onClick={() => navigate(nav.path)}
                style={{
                  background: 'var(--nova-surface-elevated)',
                  border: '1px solid var(--nova-border)',
                  boxShadow: 'var(--nova-shadow-sm)',
                }}
                className="text-left p-4 rounded-2xl hover:border-[var(--nova-border-strong)] transition-all cursor-pointer group"
              >
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[14px] font-semibold">{nav.label}</span>
                  <ArrowRight className="w-3.5 h-3.5 opacity-40 group-hover:opacity-90 group-hover:translate-x-0.5 transition-all" />
                </div>
                <p className="text-xs line-clamp-2" style={{ color: 'var(--nova-text-secondary)' }}>
                  {nav.description || p.manifest.description}
                </p>
                <div className="mt-3 flex items-center gap-1.5">
                  <Badge tone="neutral">v{p.manifest.version}</Badge>
                  <Badge tone="accent">{p.manifest.category}</Badge>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Recent Cloud Runs */}
      <Card elevated>
        <CardHeader>
          <CardTitle>最近云端任务记录</CardTitle>
          <span className="text-xs" style={{ color: 'var(--nova-text-muted)' }}>
            点击任意记录查看完整日志与产物路径
          </span>
        </CardHeader>
        <CardContent className="p-0">
          {runs.length === 0 ? (
            <EmptyState
              title="暂无云端运行记录"
              description="启用工作负载或训练插件后即可发起云端任务，所有进度与日志将通过单条 SSE 实时同步至此。"
              action={
                <Button variant="secondary" onClick={() => navigate('/plugins')}>
                  <Puzzle className="w-3.5 h-3.5" />
                  管理工作台插件
                </Button>
              }
            />
          ) : (
            <div className="divide-y" style={{ borderColor: 'var(--nova-border)' }}>
              {runs.slice(0, 10).map((run) => {
                const isActive = ACTIVE_SET.has(run.status);
                const tone =
                  run.status === 'completed'
                    ? 'active'
                    : run.status === 'failed'
                      ? 'error'
                      : isActive
                        ? 'warning'
                        : 'idle';
                return (
                  <button
                    key={run.id}
                    type="button"
                    onClick={() => setInspectRunId(run.id)}
                    className="w-full text-left px-5 py-3 flex items-center justify-between gap-4 hover:bg-[var(--nova-surface-hover)] transition-colors cursor-pointer"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2.5">
                        <StatusDot tone={tone} pulse={isActive} />
                        <span className="text-[13px] font-medium truncate">{run.title}</span>
                        <Badge tone="neutral">{run.kind}</Badge>
                        {run.session?.hardware ? <Badge tone="accent">{run.session.hardware}</Badge> : null}
                      </div>
                      <div className="text-[11px] mt-1 truncate" style={{ color: 'var(--nova-text-secondary)' }}>
                        {run.metrics.message || `状态：${run.status}`}
                        {run.metrics.totalSteps
                          ? ` · 进度 ${run.metrics.step ?? 0}/${run.metrics.totalSteps}`
                          : ''}
                      </div>
                    </div>
                    <div className="text-right flex-shrink-0">
                      <div className="text-xs font-mono tabular-nums" style={{ color: 'var(--nova-text-secondary)' }}>
                        {new Date(run.startedAt).toLocaleString('zh-CN', { hour12: false })}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <InspectorDrawer
        open={inspectRunId !== null}
        title={detailQuery.data?.run.title || '任务运行详情'}
        subtitle={detailQuery.data?.run.id}
        onClose={() => setInspectRunId(null)}
      >
        {detailQuery.isLoading ? (
          <div className="text-xs py-8 text-center" style={{ color: 'var(--nova-text-muted)' }}>
            正在加载运行日志...
          </div>
        ) : detailQuery.data ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="neutral">{detailQuery.data.run.status}</Badge>
              <Badge tone="accent">{detailQuery.data.run.kind}</Badge>
              {detailQuery.data.run.session?.name ? (
                <Badge tone="neutral">{detailQuery.data.run.session.name}</Badge>
              ) : null}
            </div>
            <div
              style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }}
              className="rounded-xl p-3 text-xs space-y-1.5"
            >
              <div>{detailQuery.data.run.metrics.message || '无状态摘要'}</div>
              {detailQuery.data.run.metrics.localOutputPath ? (
                <div className="font-mono text-[11px] break-all" style={{ color: 'var(--nova-text-secondary)' }}>
                  本机产物：{detailQuery.data.run.metrics.localOutputPath}
                </div>
              ) : null}
              {detailQuery.data.run.metrics.driveOutputPath ? (
                <div className="font-mono text-[11px] break-all" style={{ color: 'var(--nova-text-secondary)' }}>
                  Drive 产物：{detailQuery.data.run.metrics.driveOutputPath}
                </div>
              ) : null}
            </div>
            <TerminalLog lines={detailQuery.data.logs} maxHeightClass="max-h-[420px]" />
          </div>
        ) : null}
      </InspectorDrawer>
    </div>
  );
};
