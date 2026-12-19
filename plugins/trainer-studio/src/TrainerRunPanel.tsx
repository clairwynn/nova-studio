import React, { useState } from 'react';
import { Square, ExternalLink, CheckCircle2 } from 'lucide-react';
import type { PluginClientHost, RunEventRecord, RunRecord } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, ProgressBar, StatusDot, TerminalLog } from '@nova/ui';

export const ACTIVE_TRAIN_STATUSES = [
  'grabbing',
  'mounting',
  'awaiting_auth',
  'uploading',
  'installing',
  'running',
  'finishing',
  'cancelling',
];

interface TrainerRunPanelProps {
  host: PluginClientHost;
  pluginId: string;
  activeRun: RunRecord;
  logs: RunEventRecord[];
  cancelling?: boolean;
  onCancel: (stopSession: boolean) => void;
}

export const TrainerRunPanel: React.FC<TrainerRunPanelProps> = ({
  host,
  pluginId,
  activeRun,
  logs,
  cancelling = false,
  onCancel,
}) => {
  const [confirming, setConfirming] = useState(false);
  const isRunning = ACTIVE_TRAIN_STATUSES.includes(activeRun.status);
  const showAuthBanner = activeRun.status === 'awaiting_auth' && Boolean(activeRun.metrics.authUrl);
  const cancelDisabled = cancelling || activeRun.status === 'cancelling';

  const handleConfirmDrive = async () => {
    if (confirming) return;
    setConfirming(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/confirm-drive`, {
        method: 'POST',
        body: JSON.stringify({ runId: activeRun.id }),
      });
      host.toast('info', '已确认授权，正在继续挂载 Drive');
    } catch (err) {
      host.toast('error', '确认授权失败', err instanceof Error ? err.message : String(err));
    } finally {
      setConfirming(false);
    }
  };

  return (
    <Card elevated>
      <CardHeader>
        <div className="flex items-center gap-2.5">
          <StatusDot
            tone={
              activeRun.status === 'completed'
                ? 'active'
                : activeRun.status === 'failed'
                  ? 'error'
                  : isRunning
                    ? 'warning'
                    : 'idle'
            }
            pulse={isRunning}
          />
          <CardTitle>{activeRun.title}</CardTitle>
          <Badge tone="neutral">{activeRun.status}</Badge>
          {activeRun.session?.name ? <Badge tone="accent">{activeRun.session.name}</Badge> : null}
        </div>
        {isRunning ? (
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" disabled={cancelDisabled} onClick={() => onCancel(false)}>
              <Square className="w-3 h-3" />
              仅停训练（留卡）
            </Button>
            <Button variant="danger" size="sm" disabled={cancelDisabled} onClick={() => onCancel(true)}>
              <Square className="w-3 h-3" />
              停训并释放云卡
            </Button>
          </div>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-4">
        {showAuthBanner ? (
          <div
            style={{ background: 'rgba(255,149,0,0.1)', border: '1px solid rgba(255,149,0,0.3)' }}
            className="rounded-xl p-4 flex flex-wrap items-center justify-between gap-3"
          >
            <div className="text-xs space-y-1">
              <div className="font-semibold">需要完成 Google Drive 浏览器授权</div>
              <div style={{ color: 'var(--nova-text-secondary)' }}>
                请确保使用同一账号（{activeRun.metrics.authAccountEmail || '当前 Colab 账号'}）打开授权页完成后点击确认。
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="sm" onClick={() => host.openExternal(activeRun.metrics.authUrl!)}>
                <ExternalLink className="w-3.5 h-3.5" />
                打开授权链接
              </Button>
              <Button variant="primary" size="sm" disabled={confirming} onClick={handleConfirmDrive}>
                <CheckCircle2 className="w-3.5 h-3.5" />
                {confirming ? '确认中...' : '我已完成授权，继续挂载'}
              </Button>
            </div>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <div className="flex justify-between text-xs tabular-nums">
            <span style={{ color: 'var(--nova-text-secondary)' }}>{activeRun.metrics.message || activeRun.status}</span>
            {activeRun.metrics.totalSteps ? (
              <span className="font-medium">
                {activeRun.metrics.step ?? 0} / {activeRun.metrics.totalSteps}
                {typeof activeRun.metrics.loss === 'number' ? ` · loss ${activeRun.metrics.loss.toFixed(4)}` : ''}
              </span>
            ) : null}
          </div>
          {activeRun.metrics.totalSteps ? (
            <ProgressBar value={activeRun.metrics.step ?? 0} max={activeRun.metrics.totalSteps} />
          ) : null}
        </div>

        <TerminalLog lines={logs} />
      </CardContent>
    </Card>
  );
};
