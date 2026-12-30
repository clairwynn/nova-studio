import React from 'react';
import {
  AlertTriangle, CheckCircle2, Cpu, Download, FolderOpen,
  HardDrive, Key, Puzzle, RotateCcw, Shield, Wrench, Zap,
} from 'lucide-react';
import type { CloudDownloadProgress, PluginClientHost, RunRecord } from '@stelaxis/plugin-sdk';
import { Badge, Button, ProgressBar } from '@stelaxis/ui';
import type {
  DownloadBannerState, PreflightActionHint, SmokeTestResult, TrainerPreflightCheckItem,
} from '../../src/preflightTypes.js';
import {
  formatDownloadBannerFromMetrics, getRunMetrics, sanitizeDownloadText, type RunMetricsExtended,
} from './monitorTypes.js';

export interface PreflightDownloadBannerProps {
  host: PluginClientHost;
  run: RunRecord;
  liveDownloadProgress?: CloudDownloadProgress | null;
  bannerState?: DownloadBannerState | null;
  onApplyPreflightFix?: (action: PreflightActionHint) => void;
  onNavigate?: (path: string) => void;
  onFallbackWizard?: () => void;
}

const CAPSULE = { background: 'var(--stelaxis-surface-elevated)', borderColor: 'var(--stelaxis-border)' };
const FAIL_BOX = { background: 'rgba(255,59,48,0.08)', borderColor: 'rgba(255,59,48,0.28)' };
const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');
const TRACE_RE = /Traceback\s*\(most recent call last\)|^\s*File\s+"[^"]+",\s*line\s+\d+/im;

const DEFAULT_ROUTES: Readonly<Partial<Record<PreflightActionHint['kind'], string>>> = {
  open_settings_hf: '/settings',
  open_settings_civitai: '/settings',
  open_dataset: '/p/stelaxis.dataset-studio',
  open_plugins: '/plugins',
};

const DEFAULT_LABELS: Readonly<Record<PreflightActionHint['kind'], string>> = {
  open_settings_hf: '去填写 HF_TOKEN',
  open_settings_civitai: '去填写 Civitai Token',
  open_dataset: '前往检查数据集',
  apply_autofix: '自动开启低显存策略',
  open_plugins: '前往插件中心',
  switch_gpu: '切换更高显存显卡',
  disable_smoke: '关闭冒烟并重试',
};

function truncateLine(line: string, maxLen = 140): string {
  const flat = sanitizeDownloadText(line).replace(/\s+/g, ' ').trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

export function sanitizeOneLineReason(raw?: string | null): string {
  if (typeof raw !== 'string') return '';
  const stripped = raw.replace(ANSI_RE, '').trim();
  if (!stripped) return '';
  if (TRACE_RE.test(stripped)) {
    const pre = (stripped.split(/Traceback\s*\(most recent call last\)/i)[0] ?? '')
      .split(/\r?\n/).map((l) => l.trim()).find((l) => l.length >= 4 && !/^File\s+"/.test(l));
    if (pre) return truncateLine(pre);
    if (/CUDA\s+out\s+of\s+memory|OutOfMemoryError/i.test(stripped)) {
      return '1 步冒烟触发显存不足（CUDA OOM），建议开启低显存策略';
    }
    const modMatch = stripped.match(/No module named ['"]([^'"\r\n]+)['"]/i);
    if (modMatch?.[1] || /ModuleNotFoundError|ImportError/i.test(stripped)) {
      return modMatch?.[1]
        ? `训练环境缺少依赖模块（${sanitizeDownloadText(modMatch[1])}），请检查引擎安装日志`
        : '训练环境缺少依赖模块，请检查引擎安装日志';
    }
    const tail = stripped.split(/\r?\n/).map((l) => l.trim())
      .filter((l) => l && !/^(?:File\s+"|Traceback)/.test(l)).pop();
    return truncateLine(tail || '预检或冒烟执行异常，请查看终端日志');
  }
  const first = stripped.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
  return truncateLine(first);
}

export function isVerifiedSmokePass(smoke: SmokeTestResult | null | undefined): smoke is SmokeTestResult {
  if (!smoke || !smoke.executed || !smoke.ok || smoke.unsupported) return false;
  if (smoke.code === 'SMOKE_UNSUPPORTED' || smoke.code === 'SMOKE_EXTRA_STEPS' || smoke.oomDetected || smoke.importError) return false;
  if (smoke.peakVramSource === 'total_memory') return false;
  const steps = smoke.executedSteps ?? 1;
  return Number.isFinite(steps) && steps === 1;
}

export function hasPreflightOrSmokeFailure(run: RunRecord): boolean {
  const m = getRunMetrics(run);
  const smoke = m.smokeSummary ?? m.preflightReport?.smokeSummary;
  return Boolean(
    (smoke && !smoke.ok) ||
    (m.preflightReport && (!m.preflightReport.ok || Boolean(m.preflightReport.blockingCheck))) ||
    m.preflightOk === false ||
    (run.status === 'failed' && Boolean(m.preflightAction)),
  );
}

function resolveFailureAction(
  m: RunMetricsExtended,
  blocking: TrainerPreflightCheckItem | null,
  smoke: SmokeTestResult | null,
): PreflightActionHint | null {
  const explicit = m.preflightAction
    ?? blocking?.action
    ?? smoke?.action
    ?? m.preflightReport?.checks.find((c) => c.severity === 'error' && c.action)?.action
    ?? null;
  if (explicit) {
    const needsPatch = explicit.kind === 'apply_autofix' || explicit.kind === 'switch_gpu';
    const patch = needsPatch
      ? (explicit.autoFixPatch ?? smoke?.autoFixPatch ?? m.preflightReport?.autoFixPatch)
      : explicit.autoFixPatch;
    return {
      ...explicit,
      label: explicit.label?.trim() || DEFAULT_LABELS[explicit.kind],
      route: explicit.route ?? DEFAULT_ROUTES[explicit.kind],
      ...(patch && Object.keys(patch).length > 0 ? { autoFixPatch: patch } : {}),
    };
  }
  if (smoke?.unsupported || smoke?.code === 'SMOKE_UNSUPPORTED' || blocking?.code === 'SMOKE_UNSUPPORTED') {
    return { kind: 'disable_smoke', label: DEFAULT_LABELS.disable_smoke };
  }
  const patch = smoke?.autoFixPatch ?? m.preflightReport?.autoFixPatch;
  if (patch && Object.keys(patch).length > 0) {
    return { kind: 'apply_autofix', label: DEFAULT_LABELS.apply_autofix, autoFixPatch: patch };
  }
  if (blocking?.id === 'token') {
    const kind = /civitai/i.test(`${blocking.detail} ${blocking.code ?? ''}`) ? 'open_settings_civitai' : 'open_settings_hf';
    return { kind, label: DEFAULT_LABELS[kind], route: '/settings' };
  }
  if (blocking?.id === 'dataset') {
    return { kind: 'open_dataset', label: DEFAULT_LABELS.open_dataset, route: '/p/stelaxis.dataset-studio' };
  }
  if (blocking?.id === 'vram' || smoke?.oomDetected || m.oomDetected) {
    return { kind: 'switch_gpu', label: DEFAULT_LABELS.switch_gpu };
  }
  return null;
}

const ActionIcon: React.FC<{ kind: PreflightActionHint['kind'] }> = ({ kind }) => {
  if (kind === 'open_settings_hf' || kind === 'open_settings_civitai') return <Key className="w-3.5 h-3.5" />;
  if (kind === 'open_dataset') return <FolderOpen className="w-3.5 h-3.5" />;
  if (kind === 'apply_autofix') return <Zap className="w-3.5 h-3.5" />;
  if (kind === 'switch_gpu') return <Cpu className="w-3.5 h-3.5" />;
  if (kind === 'disable_smoke') return <RotateCcw className="w-3.5 h-3.5" />;
  if (kind === 'open_plugins') return <Puzzle className="w-3.5 h-3.5" />;
  return <Wrench className="w-3.5 h-3.5" />;
};

export const PreflightDownloadBanner: React.FC<PreflightDownloadBannerProps> = ({
  host, run, liveDownloadProgress, bannerState, onApplyPreflightFix, onNavigate, onFallbackWizard,
}) => {
  const m = getRunMetrics(run);
  const report = m.preflightReport ?? null;
  const smoke = m.smokeSummary ?? report?.smokeSummary ?? null;
  const blocking = report?.blockingCheck ?? report?.checks.find((c) => c.severity === 'error' || !c.ok) ?? null;
  const failureActive = hasPreflightOrSmokeFailure(run);
  const banner = bannerState !== undefined ? bannerState : formatDownloadBannerFromMetrics(run, liveDownloadProgress);
  const showDownload = Boolean(
    banner && banner.stage !== 'idle' && banner.stage !== 'skipped' && !(banner.stage === 'failed' && failureActive),
  );
  const showSmokeOk = !failureActive && isVerifiedSmokePass(smoke);
  if (!showDownload && !showSmokeOk && !failureActive) return null;

  const pct = !banner ? 0 : banner.cacheHit || banner.stage === 'done'
    ? 100 : banner.totalBytes > 0 ? Math.max(0, Math.min(100, (banner.downloadedBytes / banner.totalBytes) * 100)) : 0;
  const summaryLine = banner ? sanitizeOneLineReason(banner.summaryText) : '';
  const smokeFailed = Boolean(smoke && !smoke.ok);
  const smokeUnsupported = Boolean(smoke?.unsupported || smoke?.code === 'SMOKE_UNSUPPORTED' || blocking?.code === 'SMOKE_UNSUPPORTED');
  const failureReason = failureActive
    ? sanitizeOneLineReason(smokeFailed ? (smoke?.detail || blocking?.detail || m.message) : (blocking?.detail ?? m.message))
      || (smokeUnsupported
        ? '当前引擎或脚本不支持受控 1 步冒烟，请关闭冒烟探测后重试'
        : smokeFailed
          ? '1 步冒烟探测未通过，请调整显存或环境配置'
          : '启动前预检未通过，请修复后重试')
    : '';
  const failureAction = failureActive ? resolveFailureAction(m, blocking, smoke) : null;
  const showPreserved = failureActive && m.autoStopped === false && (Boolean(run.session) || /保留云卡|未自动释放|未释放/.test(m.message ?? ''));

  const handleAction = (action: PreflightActionHint) => {
    const route = action.route ?? DEFAULT_ROUTES[action.kind];
    if (route && (action.kind === 'open_settings_hf' || action.kind === 'open_settings_civitai' || action.kind === 'open_dataset' || action.kind === 'open_plugins')) {
      (onNavigate ?? host.navigate)(route);
      return;
    }
    if (onApplyPreflightFix) { onApplyPreflightFix(action); return; }
    if (route) { (onNavigate ?? host.navigate)(route); return; }
    onFallbackWizard?.();
  };

  return (
    <div className="space-y-2.5 min-w-0" data-testid="preflight-download-banner">
      {showDownload && banner && (
        <div style={CAPSULE} className="rounded-xl border px-3.5 py-2.5 space-y-2 min-w-0" data-testid="download-progress-banner">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs min-w-0">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              {banner.cacheHit
                ? <HardDrive className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--stelaxis-green)' }} />
                : <Download className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--stelaxis-accent)' }} />}
              <span className="font-medium tabular-nums truncate" data-testid="download-summary-text" title={summaryLine}>{summaryLine}</span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0 tabular-nums">
              {banner.cacheHit
                ? <span data-testid="download-cache-hit-badge"><Badge tone="success">缓存命中</Badge></span>
                : banner.totalBytes > 0 && <span className="text-[11px] font-medium" style={{ color: 'var(--stelaxis-text-secondary)' }}>{Math.round(pct)}%</span>}
            </div>
          </div>
          <div role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} data-testid="download-progress-bar">
            <ProgressBar value={pct} max={100} />
          </div>
        </div>
      )}

      {showSmokeOk && smoke && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs tabular-nums min-w-0" data-testid="smoke-metrics-capsule">
          <Badge tone="success"><CheckCircle2 className="w-3 h-3" />1步冒烟通过</Badge>
          {typeof smoke.peakVramGb === 'number' && Number.isFinite(smoke.peakVramGb) && smoke.peakVramGb > 0 && smoke.peakVramSource !== 'total_memory' && (
            <span data-testid="smoke-peak-vram"><Badge tone="neutral">峰值显存 {smoke.peakVramGb.toFixed(1)} GB</Badge></span>
          )}
          {typeof smoke.stepDurationSec === 'number' && Number.isFinite(smoke.stepDurationSec) && smoke.stepDurationSec > 0 && (
            <span data-testid="smoke-step-duration"><Badge tone="neutral">步耗时 {smoke.stepDurationSec.toFixed(1)}s</Badge></span>
          )}
          {smoke.slowWarning && <span data-testid="smoke-slow-warning"><Badge tone="warning">步耗时偏慢</Badge></span>}
        </div>
      )}

      {failureActive && (
        <div style={FAIL_BOX} className="rounded-xl border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5 text-xs min-w-0" data-testid="preflight-failure-banner">
          <div className="flex items-start gap-2 min-w-0 flex-1">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" style={{ color: 'var(--stelaxis-red)' }} />
            <div className="space-y-1 min-w-0 flex-1">
              <div className="font-medium break-words" style={{ color: 'var(--stelaxis-red)' }} data-testid="preflight-failure-reason">{failureReason}</div>
              {showPreserved && (
                <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--stelaxis-text-secondary)' }} data-testid="failure-card-preserved-badge">
                  <Shield className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--stelaxis-accent)' }} />
                  <span>云卡已保留，未自动释放</span>
                </div>
              )}
            </div>
          </div>
          {failureAction && (
            <Button type="button" variant="secondary" size="sm" data-testid="btn-preflight-fix" data-action-kind={failureAction.kind} onClick={() => handleAction(failureAction)}>
              <ActionIcon kind={failureAction.kind} />{failureAction.label}
            </Button>
          )}
        </div>
      )}
    </div>
  );
};
