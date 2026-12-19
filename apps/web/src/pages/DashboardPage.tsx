import React from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Puzzle, Play, RefreshCw } from 'lucide-react';
import type { PluginDescriptor, RunRecord } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, EmptyState, MetricCard, StatusDot } from '@nova/ui';
import { apiFetch } from '../lib/api.js';

const ACTIVE_SET = new Set(['grabbing', 'mounting', 'awaiting_auth', 'uploading', 'installing', 'running', 'finishing']);

export const DashboardPage: React.FC<{ plugins: PluginDescriptor[] }> = ({ plugins }) => {
  const navigate = useNavigate();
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

  const runs = runsQuery.data?.runs ?? [];
  const activeRuns = runs.filter((r) => ACTIVE_SET.has(r.status));
  const activePlugins = plugins.filter((p) => p.status === 'active');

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
          <Button variant="primary" onClick={() => navigate('/p/nova.trainer-studio')}>
            <Play className="w-3.5 h-3.5" />
            开始云端炼丹
          </Button>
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
          hint="支持运行时动态热启停与重载"
          dot="active"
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
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3.5">
          {activePlugins
            .filter((p) => p.manifest.contributes.navItems.length > 0)
            .map((p) => {
              const nav = p.manifest.contributes.navItems[0]!;
              return (
                <button
                  key={p.manifest.id}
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
                    {p.manifest.description || nav.description}
                  </p>
                  <div className="mt-3 flex items-center gap-1.5">
                    <Badge tone="neutral">v{p.manifest.version}</Badge>
                    <Badge tone="accent">{p.manifest.category}</Badge>
                  </div>
                </button>
              );
            })}
        </div>
      </div>

      {/* Recent Cloud Runs */}
      <Card elevated>
        <CardHeader>
          <CardTitle>最近云端任务记录</CardTitle>
          <span className="text-xs" style={{ color: 'var(--nova-text-muted)' }}>
            持久化于本地 SQLite · 客户端重启自动重附着活跃任务
          </span>
        </CardHeader>
        <CardContent className="p-0">
          {runs.length === 0 ? (
            <EmptyState
              title="暂无云端运行记录"
              description="前往「云端炼丹」或「ComfyUI 隧道」发起一次任务，进度与日志将通过 SSE 实时同步至此。"
              action={
                <Button variant="secondary" onClick={() => navigate('/plugins')}>
                  <Puzzle className="w-3.5 h-3.5" />
                  查看已装插件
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
                  <div
                    key={run.id}
                    className="px-5 py-3 flex items-center justify-between gap-4 hover:bg-[var(--nova-surface-hover)] transition-colors"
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
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
};
