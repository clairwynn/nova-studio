import React, { useEffect, useRef, useState } from 'react';
import { Monitor, RefreshCw } from 'lucide-react';
import type { PluginClientHost, ModelAssetSource } from '@stelaxis/plugin-sdk';
import { Button, ErrorState, Skeleton, Input, SegmentedControl } from '@stelaxis/ui';
import { ComfyLauncher } from './ui/ComfyLauncher.js';
import { ComfyLinkedSelectionNotice } from './ui/ComfyLinkedSelectionNotice.js';
import { isComfyPluginAvailable, useComfyLinkedSelection } from './ui/useComfyLinkedSelection.js';
import { useComfyState } from './ui/useComfyState.js';

import { FleetPanel } from './ui/FleetPanel.js';
import { modeNames, useInstances } from './ui/useInstances.js';
import { buildStartLaunchPayload } from './ui/comfyPayload.js';
import type { ComfyLaunchPayload } from './ui/comfyTypes.js';
import { ComfyModelShelf, type StoredModelChoice } from './ui/ComfyModelShelf.js';
import { WorkflowPreview, LaunchReview } from './ui/LaunchReview.js';

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const selection = useComfyLinkedSelection(host, pluginId, typeof window === 'undefined' ? '' : window.location.search);
  const s = useComfyState(host, pluginId, selection.links);
  const fleet = useInstances(host,pluginId);
  const [review, setReview] = useState<ComfyLaunchPayload>();
  const [storedModel, setStoredModel] = useState<StoredModelChoice>();
  const [localModelIds, setLocalModelIds] = useState<string[]>([]);
  const storageAvailable=isComfyPluginAvailable(host,'stelaxis.storage-cloud')&&Boolean(s.meta?.hasStorageCloud);
  const reload=()=>{void fleet.refresh(true);void s.loadMetaAndPresets();};
  const payload=(cloudAssets:ModelAssetSource[]):ComfyLaunchPayload=>({...buildStartLaunchPayload({
    meta:s.meta,providerId:s.providerId,hardware:s.hardware,fallbackTiers:s.fallbackTiers,reuseSession:s.reuseSession,presetId:s.presetId,
    localPort:Number(s.localPort),customNodes:s.customNodes,selectedWorkflows:s.selectedWorkflows,
    selectedLoras:s.selectedLoras,cloudAssets,useDrive:fleet.mode==='remote_drive',driveSubdir:s.driveSubdir,
    links:selection.links,avoidKeys:[s.meta?.latestRetryableRun?.idempotencyKey],
  }),...(localModelIds.length?{localModelIds}:{}),
    ...(storedModel&&!selection.links?.storageFavorite?{storageFavorite:storedModel.id,storageFavoriteIdentity:storedModel.identity}:{})});
  const matching=fleet.snapshots.find(snap=>snap.commit===s.presets.find(p=>p.id===s.presetId)?.comfyRef);
  const linkedDelivery = selection.links?.deliverySelection;
  const launchIntent = useRef<number | null>(null);
  useEffect(() => {
    const handoff = host.handoff;
    if (!s.meta || handoff?.kind !== 'spotlight.comfy' || launchIntent.current === handoff.id) return;
    launchIntent.current = handoff.id;
    fleet.showLauncher(true);
    if (s.activeRun?.status === 'failed') s.handleBackToLauncher();
  }, [host.handoff, s.activeRun, s.handleBackToLauncher, s.meta]);

  return (
    <div className="max-w-5xl mx-auto px-6 py-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[22px] font-semibold tracking-tight">ComfyUI</h1>
        <div className="flex items-center gap-2">
          {fleet.selected?<Button size="sm" variant="secondary" onClick={()=>fleet.showLauncher(true)}>新建实例</Button>:
            !!fleet.active.length&&<Button size="sm" variant="secondary" onClick={()=>fleet.open(fleet.active[0]!.id)}>返回运行页</Button>}
          <Button type="button" variant="secondary" size="sm" onClick={reload}>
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

      {fleet.error&&<p role="alert" className="text-xs text-[var(--stelaxis-amber)]">{fleet.error}</p>}
      {fleet.active.length>1&&<div className="max-w-full overflow-x-auto">
        <SegmentedControl value={fleet.selected?.id??''} onChange={fleet.open} options={fleet.active.map(i=>({
          label:String(i.hardware)+' · '+String(i.name),value:i.id,
        }))}/>
      </div>}
      {review&&<LaunchReview payload={review} api={fleet.api} onClose={()=>setReview(undefined)} onStarted={fleet.started}/>}
      {!fleet.selected&&fleet.failed.length>0&&<div className="max-w-3xl mx-auto flex flex-wrap items-center gap-2 text-xs">
        <span>可恢复的实例</span>
        {fleet.failed.slice(0,3).map(f=><Button key={f.id} size="sm" variant="ghost" onClick={()=>fleet.open(f.id)}>
          {String(f.name)} · 查看</Button>)}
      </div>}
      {selection.present ? (
        <ComfyLinkedSelectionNotice preview={selection.preview} clear={selection.clear} syncing={s.syncing || s.busy || s.restarting}
          onSync={linkedDelivery&&fleet.selected?.active?()=>{
            const runId=fleet.selected?.id;
            if(!runId)return;
            void fleet.api.post('/sync-lora',{runId,deliverySelection:linkedDelivery})
              .then(()=>host.toast('success','已同步到所选实例'))
              .catch(error=>host.toast('error','同步未完成',error instanceof Error?error.message:String(error)));
          }:undefined}
        />
      ) : null}

      {fleet.selected?<FleetPanel key={fleet.selected.id} api={fleet.api} item={fleet.selected} reload={reload} started={fleet.started}/>:
        s.metaError ? <ErrorState description="暂时无法读取 ComfyUI 启动配置。" onRetry={() => void s.loadMetaAndPresets()} /> : !s.meta ? <Skeleton label="正在加载启动配置" /> : (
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
          fallbackTiers={s.fallbackTiers}
          onChangeFallbackTiers={s.setFallbackTiers}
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
          storageAvailable={storageAvailable}
          assetShelf={<ComfyModelShelf api={fleet.api} storedAvailable={storageAvailable} storedLocked={Boolean(selection.links?.storageFavorite)}
            stored={storedModel} onStored={setStoredModel} localIds={localModelIds} onLocalIds={setLocalModelIds} />}
          catalogHost={host}
          selectedCloudAssetIds={s.selectedCloudAssetIds}
          onChangeSelectedCloudAssetIds={s.setSelectedCloudAssetIds}
          starting={s.busy}
          linkedSelectionBlocked={selection.blocked||Boolean(storedModel&&!storageAvailable)}
          onStart={assets=>setReview(payload(assets))}
          environmentInfo={<div className="text-xs text-[var(--stelaxis-text-secondary)]">
            {matching?'已锁定 · '+matching.commit.slice(0,10)+' · '+(matching.bytes?'有压缩快照':'按版本部署'):
              '成功部署后自动锁定版本 · 已记录 '+fleet.snapshots.length+' 个环境'}
          </div>}
          inspection={s.selectedWorkflows.length?<WorkflowPreview api={fleet.api} payload={payload([])}/>:undefined}
          computeInfo={<div className="flex gap-2 items-center flex-wrap text-xs text-[var(--stelaxis-text-secondary)]">
            <span>{modeNames[fleet.mode]} · 运行期间独占会话</span>
            {fleet.mode==='remote_drive'&&<Input aria-label="云盘输出子目录" className="max-w-48"
              value={s.driveSubdir} onChange={e=>s.setDriveSubdir(e.target.value)} placeholder="云盘输出子目录"/>}
            {isComfyPluginAvailable(host,'stelaxis.storage-cloud')&&
              <Button size="sm" variant="ghost" onClick={()=>host.navigate('/p/stelaxis.storage-cloud')}>缓存设置</Button>}
          </div>}
          onOpenPlugins={() => host.navigate('/plugins')}
          dismissedFailedRun={s.dismissedFailedRun}
          onReopenFailedRun={s.handleReopenFailedRun}
        />
      )}
    </div>
  );
};

export default { Page };
