import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { GpuTier, PluginClientHost, RunRecord } from '@stelaxis/plugin-sdk';
import { isComfyPluginAvailable } from './useComfyLinkedSelection.js';
import {
  confirmComfyDrive, deleteComfyPreset, extractControlError, isCrossTaskControlResponse,
  isInvalidOrStaleControlError, launchComfyDesktop, saveComfyPreset, STALE_RUN_FEEDBACK_TITLE,
} from './comfyActions.js';
import type { ComfyCustomNodeSpec, ComfyPreset, StopComfyResponse } from './comfyTypes.js';

const errMsg = (e: unknown) => e instanceof Error ? e.message : String(e);
export function useComfyTools(host: PluginClientHost, pluginId: string, hardware: GpuTier,
  activeRunRef: RefObject<RunRecord | null>, resolveControlRunId: () => {runId?: string},
  setPresets: Dispatch<SetStateAction<ComfyPreset[]>>, setPresetId: Dispatch<SetStateAction<string>>) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const [savingPreset, setSavingPreset] = useState(false); const [confirmingDrive, setConfirmingDrive] = useState(false); const [launchingDesktop, setLaunchingDesktop] = useState(false);
  const handleSavePreset = async (input: { id: string; name: string; customNodes: ComfyCustomNodeSpec[] }) => {
    if (!isComfyPluginAvailable(host, pluginId)) return false;
    setSavingPreset(true);
    try { const res = await saveComfyPreset(host, pluginId, { ...input, hardware }); setPresets(res.presets ?? []); setPresetId(res.preset.id); host.toast('success', '已保存预设', res.preset.name); return true; }
    catch (err) { host.toast('error', '保存预设失败', errMsg(err)); return false; }
    finally { setSavingPreset(false); }
  };

  const handleDeletePreset = async (id: string) => {
    if (!isComfyPluginAvailable(host, pluginId)) return false;
    try {
      setPresets(await deleteComfyPreset(host, pluginId, id));
      setPresetId((selected) => selected === id ? 'standard-image' : selected);
      host.toast('info', '已删除自定义预设'); return true;
    } catch (err) { host.toast('error', '删除预设失败', errMsg(err)); return false; }
  };

  const handleConfirmDrive = async () => {
    if (confirmingDrive || !isComfyPluginAvailable(host, pluginId)) return;
    const targetRunId = resolveControlRunId().runId; setConfirmingDrive(true);
    try {
      await confirmComfyDrive(host, pluginId, targetRunId);
      if (!isCrossTaskControlResponse(targetRunId, activeRunRef.current?.id)) host.toast('info', '已确认授权');
    } catch (err) {
      const info = extractControlError<StopComfyResponse>(err);
      const stale = isCrossTaskControlResponse(targetRunId, activeRunRef.current?.id, info.payload?.runId) || isInvalidOrStaleControlError(info.payload, info.status, info.message);
      host.toast(stale ? 'warning' : 'error', stale ? STALE_RUN_FEEDBACK_TITLE : '确认授权失败', info.message);
    } finally { setConfirmingDrive(false); }
  };

  const handleLaunchDesktop = async () => {
    if (launchingDesktop || !isComfyPluginAvailable(host, pluginId)) return;
    setLaunchingDesktop(true);
    try { await launchComfyDesktop(host, pluginId); host.toast('success', '已启动 Comfy Desktop'); }
    catch (err) { host.toast('error', '启动失败', errMsg(err)); }
    finally { timer.current = setTimeout(() => setLaunchingDesktop(false), 1200); }
  };

  return { handleSavePreset, handleDeletePreset, handleConfirmDrive, handleLaunchDesktop,
    savingPreset, confirmingDrive, launchingDesktop };
}
