import React, { useEffect, useRef } from 'react';
import { Monitor, RefreshCw } from 'lucide-react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import { Button, ErrorState, Skeleton } from '@stelaxis/ui';
import { ComfyLauncher } from './ui/ComfyLauncher.js';
import { ComfyRunningPanel } from './ui/ComfyRunningPanel.js';
import { ComfyLinkedSelectionNotice } from './ui/ComfyLinkedSelectionNotice.js';
import { isComfyPluginAvailable, useComfyLinkedSelection } from './ui/useComfyLinkedSelection.js';
import { useComfyState } from './ui/useComfyState.js';

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const selection = useComfyLinkedSelection(host, pluginId, typeof window === 'undefined' ? '' : window.location.search);
  const s = useComfyState(host, pluginId, selection.links);
  const linkedDelivery = selection.links?.deliverySelection;
  const launchIntent = useRef<number | null>(null);
  useEffect(() => {
    const handoff = host.handoff;
    if (!s.meta || handoff?.kind !== 'spotlight.comfy' || launchIntent.current === handoff.id) return;
    launchIntent.current = handoff.id;
    if (s.activeRun?.status === 'failed') s.handleBackToLauncher();
  }, [host.handoff, s.activeRun, s.handleBackToLauncher, s.meta]);

  return (
    <div className="max-w-5xl mx-auto px-6 py-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[22px] font-semibold tracking-tight">ComfyUI</h1>
        <div className="flex items-center gap-2">
          <Button type="button" variant="secondary" size="sm" onClick={() => void s.loadMetaAndPresets()}>
            <RefreshCw className="w-3.5 h-3.5" />
            刷新
          </Button>
          {s.meta?.desktopExists ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={s.launchingDesktop}
              onClick={() => void s.handleLaunchDesktop()}
            >
              <Monitor className="w-3.5 h-3.5" />
              本机 Comfy
            </Button>
          ) : null}
        </div>
      </div>

      {selection.present ? (
        <ComfyLinkedSelectionNotice preview={selection.preview} clear={selection.clear} syncing={s.syncing || s.busy || s.restarting}
          onSync={linkedDelivery && s.activeRun?.status === 'running' && s.readyUrl ? () => void s.handleSyncLoras([], [linkedDelivery]) : undefined}
        />
      ) : null}

      {s.showRunningPanel && s.activeRun ? (
        <ComfyRunningPanel
          run={s.activeRun}
          meta={s.meta}
          logs={s.logs}
          readyUrl={s.readyUrl}
          recentTrainedLoras={s.recentTrainedLoras}
          dismissedBanner={s.dismissedBanner}
          onDismissBanner={() => s.setDismissedBanner(true)}
          onOpenExternal={(url) => void host.openExternal(url)}
          onSyncLoras={s.handleSyncLoras}
          onRestartService={s.handleRestartService}
          onStop={s.handleStop}
          onConfirmDrive={s.handleConfirmDrive}
          onLaunchDesktop={s.handleLaunchDesktop}
          onRetry={s.handleRetry}
          onBackToLauncher={s.handleBackToLauncher}
          busy={s.busy}
          restarting={s.restarting}
          syncing={s.syncing}
          confirmingDrive={s.confirmingDrive}
          launchingDesktop={s.launchingDesktop}
        />
      ) : s.metaError ? <ErrorState description="暂时无法读取 ComfyUI 启动配置。" onRetry={() => void s.loadMetaAndPresets()} /> : !s.meta ? <Skeleton label="正在加载启动配置" /> : (
        <ComfyLauncher
          meta={s.meta}
          presets={s.presets}
          presetId={s.presetId}
          onSelectPreset={(id) => {
            s.setPresetId(id);
            const found = s.presets.find((p) => p.id === id);
            if (found && !s.reuseSession) s.setHardware(found.recommendedHardware);
          }}
          customNodes={s.customNodes}
          onChangeCustomNodes={s.setCustomNodes}
          onSavePreset={s.handleSavePreset}
          onDeletePreset={s.handleDeletePreset}
          savingPreset={s.savingPreset}
          providerId={s.providerId}
          onChangeProviderId={s.setProviderId}
          hardware={s.hardware}
          onChangeHardware={s.setHardware}
          reuseSession={s.reuseSession}
          onChangeReuseSession={s.setReuseSession}
          localPort={s.localPort}
          onChangeLocalPort={s.setLocalPort}
          onBlurLocalPort={() => void s.checkPort(s.localPort)}
          portCheck={s.portCheck}
          checkingPort={s.checkingPort}
          onUseSuggestedPort={(p) => {
            const str = String(p);
            s.setLocalPort(str);
            void s.checkPort(str);
          }}
          selectedWorkflows={s.selectedWorkflows}
          onChangeSelectedWorkflows={s.setSelectedWorkflows}
          selectedLoras={s.selectedLoras}
          onChangeSelectedLoras={s.setSelectedLoras}
          useDrive={s.useDrive}
          onChangeUseDrive={s.setUseDrive}
          driveSubdir={s.driveSubdir}
          onChangeDriveSubdir={s.setDriveSubdir}
          storageAvailable={isComfyPluginAvailable(host, 'stelaxis.storage-cloud')}
          selectedCloudAssetIds={s.selectedCloudAssetIds}
          onChangeSelectedCloudAssetIds={s.setSelectedCloudAssetIds}
          starting={s.busy}
          linkedSelectionBlocked={selection.blocked}
          onStart={s.handleStart}
          onOpenPlugins={() => host.navigate('/plugins')}
          dismissedFailedRun={s.dismissedFailedRun}
          onReopenFailedRun={s.handleReopenFailedRun}
        />
      )}
    </div>
  );
};

export default { Page };
