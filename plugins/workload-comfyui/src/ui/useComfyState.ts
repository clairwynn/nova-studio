import { useCallback, useEffect, useRef, useState } from 'react';
import type { GpuTier, ModelAssetSource, PluginClientHost, RunEventRecord, RunRecord } from '@stelaxis/plugin-sdk';
import type { ComfyLinkedSelection, DeliverySelection } from '../comfySelectionTypes.js';
import { canUseComfyLinks, isComfyPluginAvailable } from './useComfyLinkedSelection.js';
import {
  confirmComfyDrive, deleteComfyPreset, extractControlError, fetchLatestComfyRun, isCrossTaskControlResponse,
  isInvalidOrStaleControlError, launchComfyDesktop, normalizeOptionalRunId, resolveRestartFeedback, resolveStopFeedback,
  restartComfyService, saveComfyPreset, shouldAcceptRunSnapshot, STALE_RUN_FEEDBACK_TITLE, startComfyRun, stopComfyRun,
  syncComfyLoras, type ControlOutcomeFeedback,
} from './comfyActions.js';
import {
  buildRetryLaunchPayload, buildStartLaunchPayload, extractLaunchPayloadFromRun,
  makeFreshIdempotencyKey, mergeDeliveredTrainedLoras, resolveRunReadyUrl,
} from './comfyPayload.js';
import {
  isActiveComfyStatus, isTunnelClosePendingRun, validateLocalPortInput,
  type ComfyCustomNodeSpec, type ComfyLaunchPayload, type ComfyMetaResponse, type ComfyPreset,
  type PortCheckResponse, type RecentTrainedLora, type RestartComfyResponse, type StopComfyResponse,
} from './comfyTypes.js';

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const mergePayload = (prev: ComfyLaunchPayload | null, next: ComfyLaunchPayload | null): ComfyLaunchPayload | null =>
  (prev && next && prev.idempotencyKey === next.idempotencyKey ? prev : next);

export function useComfyState(host: PluginClientHost, pluginId: string, links?: ComfyLinkedSelection) {
  const [meta, setMeta] = useState<ComfyMetaResponse | null>(null);
  const [metaError, setMetaError] = useState(false);
  const [presets, setPresets] = useState<ComfyPreset[]>([]);
  const [presetId, setPresetId] = useState('standard-image'); const [customNodes, setCustomNodes] = useState<ComfyCustomNodeSpec[]>([]);
  const [providerId, setProviderId] = useState(''); const [hardware, setHardware] = useState<GpuTier>('L4');
  const [reuseSession, setReuseSession] = useState(''); const [localPort, setLocalPort] = useState('8188');
  const [portCheck, setPortCheck] = useState<PortCheckResponse | null>(null); const [checkingPort, setCheckingPort] = useState(false);
  const [selectedWorkflows, setSelectedWorkflows] = useState<string[]>([]); const [selectedLoras, setSelectedLoras] = useState<string[]>([]);
  const [useDrive, setUseDrive] = useState(false); const [driveSubdir, setDriveSubdir] = useState('ai-toolkit');
  const [selectedCloudAssetIds, setSelectedCloudAssetIds] = useState<string[]>([]);
  const [activeRun, setActiveRun] = useState<RunRecord | null>(null); const [readyUrl, setReadyUrl] = useState<string | null>(null);
  const [logs, setLogs] = useState<RunEventRecord[]>([]); const [recentTrainedLoras, setRecentTrainedLoras] = useState<RecentTrainedLora[]>([]);
  const [dismissedBanner, setDismissedBanner] = useState(false); const [dismissedFailedRunId, setDismissedFailedRunId] = useState<string | null>(null);
  const [lastPayload, setLastPayload] = useState<ComfyLaunchPayload | null>(null);
  const [busy, setBusy] = useState(false); const [syncing, setSyncing] = useState(false); const [restarting, setRestarting] = useState(false);
  const [savingPreset, setSavingPreset] = useState(false); const [confirmingDrive, setConfirmingDrive] = useState(false); const [launchingDesktop, setLaunchingDesktop] = useState(false);

  const activeRunRef = useRef<RunRecord | null>(null); activeRunRef.current = activeRun;
  const supersededRunIdsRef = useRef<Set<string>>(new Set());
  const busyRef = useRef(false); const restartingRef = useRef(false);
  const metaSeqRef = useRef(0);
  const controlSeqRef = useRef(0); const portSeqRef = useRef(0); const initAssetsRef = useRef(false);
  const isControlLocked = () => !isComfyPluginAvailable(host, pluginId) || busy || restarting || busyRef.current || restartingRef.current;
  const resolveControlRunId = (explicitRunId?: string): { invalid: boolean; runId: string | undefined } => {
    if (explicitRunId !== undefined) {
      const valid = normalizeOptionalRunId(explicitRunId);
      return valid ? { invalid: false, runId: valid } : { invalid: true, runId: undefined };
    }
    return { invalid: false, runId: normalizeOptionalRunId(activeRunRef.current?.id) ?? normalizeOptionalRunId(activeRun?.id) };
  };

  const applyRunSnapshot = useCallback((run: RunRecord, hydrateForm: boolean): boolean => {
    const cur = activeRunRef.current;
    if (!shouldAcceptRunSnapshot(cur, run, supersededRunIdsRef.current)) return false;
    const switchedRun = Boolean(cur && cur.id !== run.id);
    if (switchedRun && cur) supersededRunIdsRef.current.add(cur.id);
    activeRunRef.current = run; setActiveRun(run); setReadyUrl(resolveRunReadyUrl(run));
    if (switchedRun) { setLogs([]); setDismissedFailedRunId((prev) => (prev && prev !== run.id ? null : prev)); }
    const restored = extractLaunchPayloadFromRun(run);
    if (run.status !== 'failed') {
      if (switchedRun) setLastPayload((prev) => mergePayload(prev, restored));
      return true;
    }
    if (restored || switchedRun) setLastPayload((prev) => mergePayload(prev, restored));
    if (!hydrateForm || !restored) return true;
    setHardware(restored.hardware); setPresetId(restored.presetId); setLocalPort(String(restored.localPort));
    if (restored.providerId) setProviderId(restored.providerId); if (restored.reuseSession) setReuseSession(restored.reuseSession);
    if (restored.customNodes) setCustomNodes(restored.customNodes);
    if (typeof restored.useDrive === 'boolean') setUseDrive(restored.useDrive); if (restored.driveSubdir) setDriveSubdir(restored.driveSubdir);
    return true;
  }, []);

  const refreshLatestRun = useCallback(async () => {
    if (!isComfyPluginAvailable(host, pluginId)) return;
    try { const latest = await fetchLatestComfyRun(host, pluginId); if (latest && isComfyPluginAvailable(host, pluginId)) applyRunSnapshot(latest, false); }
    catch { /* ignore refresh error */ }
  }, [host, pluginId, applyRunSnapshot]);

  const checkPort = useCallback(async (rawPort: string) => {
    const seq = ++portSeqRef.current; const trimmed = rawPort.trim();
    if (!isComfyPluginAvailable(host, pluginId) || !trimmed || !/^\d+$/.test(trimmed)) { setPortCheck(null); setCheckingPort(false); return; }
    setCheckingPort(true);
    try {
      const res = await host.fetchJson<PortCheckResponse>(`/api/plugins/${pluginId}/port-check?port=${encodeURIComponent(trimmed)}`);
      if (portSeqRef.current === seq && isComfyPluginAvailable(host, pluginId)) setPortCheck(res);
    } catch { if (portSeqRef.current === seq) setPortCheck(null); }
    finally { if (portSeqRef.current === seq) setCheckingPort(false); }
  }, [host, pluginId]);

  const loadMetaAndPresets = useCallback(async () => {
    if (!isComfyPluginAvailable(host, pluginId)) return;
    const seq = ++metaSeqRef.current;
    try {
      const [m, p] = await Promise.all([
        host.fetchJson<ComfyMetaResponse>(`/api/plugins/${pluginId}/meta`),
        host.fetchJson<{ presets: ComfyPreset[] }>(`/api/plugins/${pluginId}/presets`),
      ]);
      if (seq !== metaSeqRef.current || !isComfyPluginAvailable(host, pluginId)) return;
      setMeta(m); setMetaError(false); setPresets(p.presets ?? []);
      setRecentTrainedLoras(isComfyPluginAvailable(host, 'stelaxis.trainer-studio') ? m.recentTrainedLoras ?? [] : []);
      const wfSet = new Set((m.workflows ?? []).map((w) => w.relPath));
      if (!initAssetsRef.current) { initAssetsRef.current = true; setSelectedWorkflows((m.workflows ?? []).map((w) => w.relPath)); }
      else setSelectedWorkflows((prev) => prev.filter((x) => wfSet.has(x)));
      const provs = m.providers ?? [];
      setProviderId((prev) => (prev && provs.some((x) => x.id === prev) ? prev : provs[0]?.id ?? ''));
    } catch { if (seq === metaSeqRef.current && isComfyPluginAvailable(host, pluginId)) setMetaError(true); }
  }, [host, pluginId]);

  useEffect(() => {
    if (!isComfyPluginAvailable(host, pluginId)) return;
    let cancelled = false; void loadMetaAndPresets();
    fetchLatestComfyRun(host, pluginId).then((latest) => {
      if (cancelled || !isComfyPluginAvailable(host, pluginId) || !latest || !applyRunSnapshot(latest, true)) return;
      host.fetchJson<{ logs: RunEventRecord[] }>(`/api/core/runs/${encodeURIComponent(latest.id)}/logs?limit=300`)
        .then((l) => { if (!cancelled && activeRunRef.current?.id === latest.id) setLogs(l.logs); }).catch(() => {});
    }).catch(() => {});
    return () => { cancelled = true; ++metaSeqRef.current; ++portSeqRef.current; };
  }, [host, pluginId, loadMetaAndPresets, applyRunSnapshot]);

  useEffect(() => { const timer = setTimeout(() => void checkPort(localPort), 180); return () => clearTimeout(timer); }, [localPort, checkPort]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = host.subscribe((ev) => {
      if (ev.type === 'plugin.changed') {
        ++metaSeqRef.current; ++portSeqRef.current;
        setRecentTrainedLoras([]);
        setCheckingPort(false);
        clearTimeout(timer);
        timer = setTimeout(() => void loadMetaAndPresets(), 180);
        return;
      }
      if (!isComfyPluginAvailable(host, pluginId)) return;
      if (ev.type === 'run.updated' && ev.run.pluginId === pluginId) { applyRunSnapshot(ev.run, false); }
      else if (ev.type === 'run.log' && activeRunRef.current?.id && ev.runId === activeRunRef.current.id) { setLogs((prev) => [...prev.slice(-299), ev.entry]); }
      else if (ev.type === 'comfyui.ready') {
        const cur = activeRunRef.current;
        if (cur && cur.id === ev.runId && cur.status === 'running' && !supersededRunIdsRef.current.has(ev.runId)) setReadyUrl(ev.localUrl);
      } else if (ev.type === 'train.artifact.delivered') {
        if (!isComfyPluginAvailable(host, 'stelaxis.trainer-studio')) return;
        if (ev.loraFiles.length > 0) {
          if (!host.isPluginActive) setRecentTrainedLoras((prev) => mergeDeliveredTrainedLoras(prev, ev));
          setDismissedBanner(false);
        }
        void loadMetaAndPresets();
      } else if (
        ev.type === 'compute.changed' ||
        (ev.type === 'settings.changed' && (ev.scope === pluginId || ev.scope === 'core'))
      ) { void loadMetaAndPresets(); }
    });
    return () => { unsubscribe(); clearTimeout(timer); };
  }, [host, pluginId, loadMetaAndPresets, applyRunSnapshot]);

  const executeLaunch = async (payload: ComfyLaunchPayload) => {
    if (isControlLocked()) return;
    if (payload.cloudModelAssets?.length && !isComfyPluginAvailable(host, 'stelaxis.storage-cloud')) {
      host.toast('warning', '已选云端模型不可用', '请恢复存储或重新选择');
      return;
    }
    if (!canUseComfyLinks(host, payload)) {
      host.toast('warning', '关联插件当前未启用', '清除选择后可使用默认环境');
      return;
    }
    const nextPayload: ComfyLaunchPayload = { ...payload, idempotencyKey: payload.idempotencyKey?.trim() || makeFreshIdempotencyKey() };
    const prevRun = activeRunRef.current; const prevPayload = lastPayload;
    const launchSeq = ++controlSeqRef.current; busyRef.current = true; setBusy(true); setLastPayload(nextPayload);
    try {
      const run = await startComfyRun(host, pluginId, nextPayload);
      setDismissedFailedRunId(null);
      if (prevRun && prevRun.id !== run.id) supersededRunIdsRef.current.add(prevRun.id);
      const cur = activeRunRef.current;
      if (cur?.id !== run.id && (!cur || cur.id === prevRun?.id || shouldAcceptRunSnapshot(cur, run, supersededRunIdsRef.current))) {
        if (cur) supersededRunIdsRef.current.add(cur.id);
        activeRunRef.current = run; setActiveRun(run); setReadyUrl(resolveRunReadyUrl(run)); setLogs([]);
      }
      if (controlSeqRef.current === launchSeq) host.toast('success', '正在启动云端 ComfyUI');
    } catch (err) {
      if (activeRunRef.current?.id === prevRun?.id) setLastPayload(prevPayload);
      host.toast('error', '启动失败', errMsg(err)); void checkPort(String(nextPayload.localPort));
    } finally { busyRef.current = false; setBusy(false); }
  };

  const handleStart = (cloudAssets: ModelAssetSource[]) => {
    const portRes = validateLocalPortInput(localPort);
    if (!portRes.ok || portRes.port === null) return host.toast('error', '端口无效', portRes.error);
    const curRun = activeRunRef.current ?? activeRun;
    const oldRunKey = typeof curRun?.config?.idempotencyKey === 'string' ? curRun.config.idempotencyKey : undefined;
    void executeLaunch(buildStartLaunchPayload({
      meta, providerId, hardware, reuseSession, presetId, localPort: portRes.port, customNodes,
      selectedWorkflows, selectedLoras, cloudAssets, useDrive, driveSubdir, links,
      avoidKeys: [lastPayload?.idempotencyKey, oldRunKey, meta?.latestRetryableRun?.idempotencyKey],
    }));
  };

  const handleRetry = () => void executeLaunch(buildRetryLaunchPayload({
    activeRun: activeRunRef.current ?? activeRun, lastPayload, retryableSummary: meta?.latestRetryableRun,
    fallback: { providerId, hardware, reuseSession, presetId, localPort, customNodes, selectedWorkflows, selectedLoras, useDrive, driveSubdir },
  }));

  const handleBackToLauncher = () => {
    if (isControlLocked()) return;
    const curRun = activeRunRef.current ?? activeRun; if (curRun) setDismissedFailedRunId(curRun.id);
    setLastPayload(null); void loadMetaAndPresets();
  };
  const handleReopenFailedRun = () => { setDismissedFailedRunId(null); const curRun = activeRunRef.current ?? activeRun; if (curRun) applyRunSnapshot(curRun, false); };

  const notifyControlFailure = (targetRunId: string | undefined, fb: ControlOutcomeFeedback, reqSeq: number) => {
    const cur = activeRunRef.current;
    if (targetRunId && cur?.id === targetRunId && controlSeqRef.current === reqSeq && !fb.stale && !fb.preserveReady) setReadyUrl(null);
    host.toast(fb.stale ? 'warning' : 'error', fb.title, fb.detail); void loadMetaAndPresets(); void refreshLatestRun();
  };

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

  const handleSyncLoras = async (loraPaths: string[], deliveries: DeliverySelection[] = []) => {
    const targetRunId = normalizeOptionalRunId((activeRunRef.current ?? activeRun)?.id);
    if (!targetRunId || syncing || isControlLocked() || (!loraPaths.length && !deliveries.length)) return false;
    if (deliveries.length && !isComfyPluginAvailable(host, 'stelaxis.trainer-studio')) return false;
    setSyncing(true);
    try {
      const n = await syncComfyLoras(host, pluginId, targetRunId, loraPaths, deliveries);
      if (isCrossTaskControlResponse(targetRunId, activeRunRef.current?.id)) return false;
      host.toast('success', '热同步完成', `已同步 ${n} 个 LoRA`); return true;
    } catch (err) {
      const info = extractControlError<StopComfyResponse>(err);
      const stale = isCrossTaskControlResponse(targetRunId, activeRunRef.current?.id, info.payload?.runId) || isInvalidOrStaleControlError(info.payload, info.status, info.message);
      host.toast(stale ? 'warning' : 'error', stale ? STALE_RUN_FEEDBACK_TITLE : '同步 LoRA 失败', info.message); return false;
    } finally { setSyncing(false); }
  };

  const handleRestartService = async (explicitRunId?: string) => {
    const target = resolveControlRunId(explicitRunId);
    if (target.invalid) { host.toast('warning', STALE_RUN_FEEDBACK_TITLE, '无效的任务编号 runId，未影响当前运行中的任务'); return false; }
    const targetRunId = target.runId; if (!targetRunId || isControlLocked()) return false;
    const curRun = activeRunRef.current ?? activeRun; const reqSeq = ++controlSeqRef.current; const initialStatus = curRun?.id === targetRunId ? curRun.status : undefined;
    restartingRef.current = true; setRestarting(true);
    try {
      const res = await restartComfyService(host, pluginId, targetRunId); const cur = activeRunRef.current;
      const crossTask = isCrossTaskControlResponse(targetRunId, cur?.id, res.runId);
      const fb = resolveRestartFeedback(res, crossTask ? { crossTask: true } : undefined);
      if (!fb.ok) { notifyControlFailure(targetRunId, fb, reqSeq); return false; }
      const superseded = Boolean(cur && (cur.id !== targetRunId || cur.status === 'stopped' || (initialStatus === 'running' && cur.status === 'failed')));
      if (controlSeqRef.current !== reqSeq || superseded) { if (cur?.id === targetRunId && cur.status !== 'running') setReadyUrl(null); void refreshLatestRun(); return false; }
      if (res.localUrl && cur?.id === targetRunId && cur.status === 'running') setReadyUrl(res.localUrl);
      host.toast('success', fb.title); if (cur?.status !== 'running') await refreshLatestRun();
      return true;
    } catch (err) {
      const info = extractControlError<RestartComfyResponse>(err);
      const crossTask = isCrossTaskControlResponse(targetRunId, activeRunRef.current?.id, info.payload?.runId);
      notifyControlFailure(targetRunId, resolveRestartFeedback(info.payload, { status: info.status, message: info.message, crossTask }), reqSeq);
      return false;
    } finally { restartingRef.current = false; setRestarting(false); }
  };

  const handleStop = async (stopSession: boolean, explicitRunId?: string) => {
    const target = resolveControlRunId(explicitRunId);
    if (target.invalid) { host.toast('warning', STALE_RUN_FEEDBACK_TITLE, '无效的任务编号 runId，未影响当前运行中的任务'); return false; }
    if (isControlLocked()) return false;
    const targetRunId = target.runId; const reqSeq = ++controlSeqRef.current;
    const curAtStart = activeRunRef.current ?? activeRun;
    const wasTunnelClosePending = Boolean(curAtStart && (!targetRunId || curAtStart.id === targetRunId) && isTunnelClosePendingRun(curAtStart));
    busyRef.current = true; setBusy(true);
    try {
      const res = await stopComfyRun(host, pluginId, targetRunId, stopSession);
      const cur = activeRunRef.current;
      const crossTask = isCrossTaskControlResponse(targetRunId, cur?.id, res.runId);
      const fb = resolveStopFeedback(stopSession, res, { ...(crossTask ? { crossTask: true } : {}), ...(wasTunnelClosePending ? { tunnelClosePending: true } : {}) });
      if (!fb.ok) { notifyControlFailure(targetRunId, fb, reqSeq); return false; }
      if (controlSeqRef.current === reqSeq && (!targetRunId || !cur || cur.id === targetRunId)) { setReadyUrl(null); host.toast('info', fb.title); }
      void loadMetaAndPresets(); void refreshLatestRun();
      return true;
    } catch (err) {
      const info = extractControlError<StopComfyResponse>(err);
      const crossTask = isCrossTaskControlResponse(targetRunId, activeRunRef.current?.id, info.payload?.runId);
      notifyControlFailure(targetRunId, resolveStopFeedback(stopSession, info.payload, { status: info.status, message: info.message, crossTask, tunnelClosePending: wasTunnelClosePending }), reqSeq);
      return false;
    } finally { busyRef.current = false; setBusy(false); }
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
    finally { setTimeout(() => setLaunchingDesktop(false), 1200); }
  };

  const effectiveReadyUrl = activeRun?.status === 'running' ? (readyUrl || resolveRunReadyUrl(activeRun)) : null;
  const dismissedFailedRun = activeRun?.status === 'failed' && dismissedFailedRunId === activeRun.id ? activeRun : null;
  const showRunningPanel = Boolean(activeRun && (isActiveComfyStatus(activeRun.status) || (activeRun.status === 'failed' && dismissedFailedRunId !== activeRun.id)));
  return {
    meta, metaError, presets, presetId, setPresetId, customNodes, setCustomNodes, providerId, setProviderId,
    hardware, setHardware, reuseSession, setReuseSession, localPort, setLocalPort, portCheck, checkingPort, checkPort,
    selectedWorkflows, setSelectedWorkflows, selectedLoras, setSelectedLoras, useDrive, setUseDrive,
    driveSubdir, setDriveSubdir, selectedCloudAssetIds, setSelectedCloudAssetIds,
    activeRun, readyUrl: effectiveReadyUrl, dismissedFailedRun, logs, recentTrainedLoras, dismissedBanner, setDismissedBanner,
    setDismissedFailedRunId, busy, syncing, restarting, savingPreset, confirmingDrive, launchingDesktop,
    showRunningPanel, loadMetaAndPresets, handleStart, handleRetry, handleBackToLauncher, handleReopenFailedRun,
    handleSavePreset, handleDeletePreset, handleSyncLoras, handleRestartService, handleStop, handleConfirmDrive, handleLaunchDesktop,
  };
}
