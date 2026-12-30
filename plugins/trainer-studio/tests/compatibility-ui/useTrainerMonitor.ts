import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CloudDownloadProgress, PluginClientHost, RunEventRecord, RunRecord, RunStatus } from '@stelaxis/plugin-sdk';
import {
  appendSampleFromEvent, extractRunSamples, extractSampleFileName, getCheckpointLabel, getRunMetrics,
  isActiveTrainStatus, sanitizeDownloadProgress, type ApplyRunConfigOptions, type InterventionActionResponse,
  type RunConfigPatchResponse, type RunDeliveryState, type RunHistoryItem, type RunHistoryResponse, type SamplePreviewItem,
} from './monitorTypes.js';
import type { CatalogResponse } from './wizardTypes.js';
import { useDiagnosticFix } from './useDiagnosticFix.js';

export interface UseTrainerMonitorOptions {
  host: PluginClientHost; pluginId: string; catalog: CatalogResponse; hasUrlDataset: boolean; skipHistoryAutoSelect?: boolean;
  onSwitchToRunView: () => void; onApplyRunConfig: (config: Record<string, unknown>, opts: ApplyRunConfigOptions) => void;
}

function normalizeHistoryItem(raw: RunHistoryItem | RunRecord): RunHistoryItem {
  if ('run' in raw && raw.run) {
    return { ...raw, sampleCount: typeof raw.sampleCount === 'number' ? raw.sampleCount : (getRunMetrics(raw.run).samples?.length ?? 0), lossHistory: Array.isArray(raw.lossHistory) ? raw.lossHistory : (getRunMetrics(raw.run).lossHistory ?? []) };
  }
  const run = raw as RunRecord, m = getRunMetrics(run), localOutputPath = m.localOutputPath ?? null;
  return { run, localOutputPath, canResume: false, ...(!localOutputPath ? { resumeBlockedReason: '该历史任务未记录专属产物目录或归属不明，禁止自动续训' } : {}), sampleCount: m.samples?.length ?? 0, lossHistory: m.lossHistory ?? [] };
}

function mergeSamples(a: readonly SamplePreviewItem[], b: readonly SamplePreviewItem[]): SamplePreviewItem[] {
  const map = new Map<string, SamplePreviewItem>();
  for (const item of [...a, ...b]) map.set(item.key, item);
  return Array.from(map.values()).sort((x, y) => x.step - y.step || x.promptIndex - y.promptIndex || x.createdAt - y.createdAt);
}

export function useTrainerMonitor(opts: UseTrainerMonitorOptions) {
  const { host, pluginId, catalog, hasUrlDataset, skipHistoryAutoSelect = false, onSwitchToRunView, onApplyRunConfig } = opts;
  const [selectedRun, setSelectedRun] = useState<RunRecord | null>(null), [logs, setLogs] = useState<RunEventRecord[]>([]);
  const [samples, setSamples] = useState<SamplePreviewItem[]>([]), [history, setHistory] = useState<RunHistoryItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false), [sampling, setSampling] = useState(false);
  const [gracefulStopping, setGracefulStopping] = useState(false), [cancelling, setCancelling] = useState(false);
  const [confirmingDrive, setConfirmingDrive] = useState(false), [resumingRunId, setResumingRunId] = useState<string | null>(null);
  const [liveCheckpoint, setLiveCheckpoint] = useState<string | null>(null), [deliveredLoraFiles, setDeliveredLoraFiles] = useState<string[]>([]);
  const [liveDownloadProgress, setLiveDownloadProgress] = useState<CloudDownloadProgress | null>(null);

  const selectedRunIdRef = useRef<string | null>(null);
  selectedRunIdRef.current = selectedRun?.id ?? null;
  const selectSeqRef = useRef(0), historySeqRef = useRef(0), initializedRef = useRef(false);
  const diagnosticFix = useDiagnosticFix({ host, pluginId, selectedRun, selectionEpoch: selectSeqRef, onApplyRunConfig });
  const historyStatusRef = useRef<Map<string, RunStatus>>(new Map()), samplesByRunRef = useRef<Map<string, SamplePreviewItem[]>>(new Map());
  const ckptByRunRef = useRef<Map<string, string>>(new Map()), seenCkptRef = useRef<Set<string>>(new Set());
  const deliveredByRunRef = useRef<Map<string, string[]>>(new Map()), downloadByRunRef = useRef<Map<string, CloudDownloadProgress>>(new Map());
  const locksRef = useRef({ sampling: false, graceful: false, cancelling: false, drive: false, resuming: false });

  const syncDownloadFromRun = useCallback((run: RunRecord, preferCached: boolean): CloudDownloadProgress | null => {
    const m = getRunMetrics(run);
    if (!isActiveTrainStatus(run.status) || m.downloadProgress === null) { downloadByRunRef.current.delete(run.id); return null; }
    const cached = downloadByRunRef.current.get(run.id) ?? null, persisted = sanitizeDownloadProgress(m.downloadProgress);
    if (preferCached) {
      const next = cached ?? persisted;
      if (next) downloadByRunRef.current.set(run.id, next); else downloadByRunRef.current.delete(run.id);
      return next;
    }
    if (persisted) {
      const next = !cached || cached.stage !== persisted.stage || persisted.downloadedBytes >= cached.downloadedBytes ? persisted : cached;
      downloadByRunRef.current.set(run.id, next);
      return next;
    }
    if (run.status !== 'downloading' && cached?.stage === 'downloading') { downloadByRunRef.current.delete(run.id); return null; }
    return cached;
  }, []);

  const selectRun = useCallback((run: RunRecord) => {
    const seq = ++selectSeqRef.current;
    selectedRunIdRef.current = run.id;
    if (!historyStatusRef.current.has(run.id)) historyStatusRef.current.set(run.id, run.status);
    setSelectedRun(run); setLogs([]);
    const merged = mergeSamples(samplesByRunRef.current.get(run.id) ?? [], extractRunSamples(run, host.apiBase, pluginId));
    samplesByRunRef.current.set(run.id, merged); setSamples(merged);
    setLiveCheckpoint(ckptByRunRef.current.get(run.id) ?? null);
    setDeliveredLoraFiles(deliveredByRunRef.current.get(run.id) ?? getRunMetrics(run).deliveryState?.loraFiles ?? []);
    setLiveDownloadProgress(syncDownloadFromRun(run, true));
    host.fetchJson<{ logs?: RunEventRecord[] }>(`/api/core/runs/${encodeURIComponent(run.id)}/logs?limit=400`)
      .then((res) => { if (selectSeqRef.current === seq && selectedRunIdRef.current === run.id && Array.isArray(res.logs)) setLogs(res.logs); }).catch(() => {});
  }, [host, pluginId, syncDownloadFromRun]);

  const loadHistory = useCallback(async (allowAutoSelect = false) => {
    const reqSeq = ++historySeqRef.current;
    setHistoryLoading(true);
    try {
      let items: RunHistoryItem[] = [];
      try {
        const res = await host.fetchJson<RunHistoryResponse>(`/api/plugins/${pluginId}/runs/history?limit=50`);
        items = (res.runs ?? res.items ?? []).map((x) => normalizeHistoryItem(x));
      } catch {
        const fb = await host.fetchJson<{ runs?: RunRecord[] }>(`/api/core/runs?kind=train&pluginId=${encodeURIComponent(pluginId)}&limit=50`);
        items = (fb.runs ?? []).map((r) => normalizeHistoryItem(r));
      }
      if (historySeqRef.current !== reqSeq) return;
      for (const item of items) historyStatusRef.current.set(item.run.id, item.run.status);
      setHistory(items);
      const curId = selectedRunIdRef.current;
      if (curId) {
        const matched = items.find((i) => i.run.id === curId);
        if (matched) {
          setSelectedRun((prev) => (prev && prev.id === curId && prev.updatedAt > matched.run.updatedAt ? prev : matched.run));
          setLiveDownloadProgress(syncDownloadFromRun(matched.run, false));
          const fromRun = extractRunSamples(matched.run, host.apiBase, pluginId);
          if (fromRun.length > 0) { const merged = mergeSamples(samplesByRunRef.current.get(curId) ?? [], fromRun); samplesByRunRef.current.set(curId, merged); setSamples(merged); }
        }
      } else if (allowAutoSelect && !skipHistoryAutoSelect && !initializedRef.current && items[0]) {
        initializedRef.current = true;
        selectRun(items[0].run);
        if (isActiveTrainStatus(items[0].run.status) && !hasUrlDataset) onSwitchToRunView();
      }
    } catch { /* keep previous history */ }
    finally { if (historySeqRef.current === reqSeq) setHistoryLoading(false); }
  }, [hasUrlDataset, host, onSwitchToRunView, pluginId, selectRun, skipHistoryAutoSelect, syncDownloadFromRun]);

  useEffect(() => { void loadHistory(true); }, [loadHistory]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const recover = () => {
      const curId = selectedRunIdRef.current, st = curId ? historyStatusRef.current.get(curId) : undefined;
      if (!curId || (st && !isActiveTrainStatus(st))) return;
      void loadHistory(false);
      host.fetchJson<{ logs?: RunEventRecord[] }>(`/api/core/runs/${encodeURIComponent(curId)}/logs?limit=400`)
        .then((res) => { if (selectedRunIdRef.current === curId && Array.isArray(res.logs)) setLogs(res.logs); }).catch(() => {});
    };
    const onVis = () => { if (typeof document !== 'undefined' && document.visibilityState === 'visible') recover(); };
    window.addEventListener('online', recover);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis);
    return () => { window.removeEventListener('online', recover); if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis); };
  }, [host, loadHistory]);

  useEffect(() => host.subscribe((ev) => {
    if (ev.type === 'run.updated' && ev.run.pluginId === pluginId) {
      const incoming = ev.run, statusChanged = historyStatusRef.current.get(incoming.id) !== incoming.status;
      historyStatusRef.current.set(incoming.id, incoming.status);
      setHistory((prev) => {
        const idx = prev.findIndex((i) => i.run.id === incoming.id);
        if (idx < 0) return [normalizeHistoryItem(incoming), ...prev];
        const next = [...prev];
        next[idx] = { ...prev[idx]!, run: incoming, lossHistory: getRunMetrics(incoming).lossHistory ?? prev[idx]!.lossHistory };
        return next;
      });
      if (incoming.status === 'failed') { deliveredByRunRef.current.delete(incoming.id); if (selectedRunIdRef.current === incoming.id) setDeliveredLoraFiles([]); }
      const nextDl = syncDownloadFromRun(incoming, false);
      if (selectedRunIdRef.current === incoming.id) {
        setSelectedRun(incoming); setLiveDownloadProgress(nextDl);
        const fromRun = extractRunSamples(incoming, host.apiBase, pluginId);
        if (fromRun.length > 0) { const merged = mergeSamples(samplesByRunRef.current.get(incoming.id) ?? [], fromRun); samplesByRunRef.current.set(incoming.id, merged); setSamples(merged); }
      }
      if (statusChanged && (incoming.status === 'running' || !isActiveTrainStatus(incoming.status))) void loadHistory(false);
    } else if (ev.type === 'storage.download.progress' && ev.runId) {
      const knownStatus = historyStatusRef.current.get(ev.runId);
      if (knownStatus && !isActiveTrainStatus(knownStatus)) return;
      const clean = sanitizeDownloadProgress(ev.progress);
      if (!clean) return;
      downloadByRunRef.current.set(ev.runId, clean);
      if (selectedRunIdRef.current === ev.runId) setLiveDownloadProgress(clean);
    } else if (ev.type === 'run.log' && selectedRunIdRef.current === ev.runId) {
      setLogs((prev) => (prev.some((l) => l.seq === ev.entry.seq) ? prev : [...prev.slice(-399), ev.entry]));
    } else if (ev.type === 'train.checkpoint.saved') {
      const ckptKey = `${ev.runId}:${ev.step}:${ev.remotePath}:${ev.syncedLocalPath ?? ''}`;
      if (seenCkptRef.current.has(ckptKey)) return;
      seenCkptRef.current.add(ckptKey);
      const label = extractSampleFileName(ev.syncedLocalPath, ev.remotePath) || `step-${ev.step}`;
      ckptByRunRef.current.set(ev.runId, label);
      if (selectedRunIdRef.current === ev.runId) setLiveCheckpoint(label);
    } else if (ev.type === 'train.sample.ready') {
      const next = appendSampleFromEvent(samplesByRunRef.current.get(ev.runId) ?? [], ev, host.apiBase, pluginId);
      samplesByRunRef.current.set(ev.runId, next);
      if (selectedRunIdRef.current === ev.runId) setSamples(next);
    } else if (ev.type === 'train.artifact.delivered') {
      deliveredByRunRef.current.set(ev.runId, [...ev.loraFiles]);
      if (selectedRunIdRef.current === ev.runId) setDeliveredLoraFiles([...ev.loraFiles]);
      host.toast('success', '权重已交付', `${ev.jobName}（${ev.loraFiles.length} 个文件）`);
      void loadHistory(false);
    }
  }), [host, loadHistory, pluginId, syncDownloadFromRun]);

  const currentHistoryItem = useMemo(() => (selectedRun ? history.find((h) => h.run.id === selectedRun.id) ?? null : null), [history, selectedRun]);
  const capabilities = useMemo(() => {
    if (!selectedRun) return { canSampleNow: false, sampleDisabledReason: '', canGracefulStop: false, gracefulStopDisabledReason: '', canResume: false, resumeDisabledReason: '' };
    const eng = catalog.engines.find((e) => e.id === selectedRun.engineId);
    const prof = eng?.profiles.find((p) => p.id === String(selectedRun.config?.profileId ?? selectedRun.config?.recipeId ?? '')) ?? null;
    const supportsSample = currentHistoryItem?.supportsMidSampling !== undefined ? currentHistoryItem.supportsMidSampling : (!selectedRun.engineId?.includes('custom-script') && prof?.capabilities.supportsMidSampling !== false);
    const supportsGraceful = currentHistoryItem?.supportsGracefulStop !== undefined ? currentHistoryItem.supportsGracefulStop : true;
    return {
      canSampleNow: selectedRun.status === 'running' && supportsSample,
      sampleDisabledReason: selectedRun.status !== 'running' ? '仅训练运行中支持立即采样' : !supportsSample ? '当前引擎或模型不支持中途采样' : '',
      canGracefulStop: selectedRun.status === 'running' && supportsGraceful,
      gracefulStopDisabledReason: selectedRun.status !== 'running' ? '仅训练运行中支持优雅早停' : !supportsGraceful ? '当前引擎不支持优雅早停' : '',
      canResume: Boolean(!isActiveTrainStatus(selectedRun.status) && currentHistoryItem?.canResume),
      resumeDisabledReason: currentHistoryItem?.resumeBlockedReason || currentHistoryItem?.resumeDisabledReason
        || (currentHistoryItem?.supportsResume === false ? '该模型不支持续训' : !currentHistoryItem?.localOutputPath ? '该历史任务未记录专属产物目录或归属不明，禁止自动续训'
          : !currentHistoryItem?.latestCheckpoint ? '本地产物目录中未找到有效的完整模型权重文件（已排除截断/损坏、优化器/训练状态与未变更续训输入）' : ''),
    };
  }, [catalog.engines, currentHistoryItem, selectedRun]);

  const onSampleNow = useCallback(async (prompt?: string) => {
    const run = selectedRun; if (!run || locksRef.current.sampling) return;
    locksRef.current.sampling = true; setSampling(true);
    try {
      const clean = prompt?.trim(), res = await host.fetchJson<InterventionActionResponse>(`/api/plugins/${pluginId}/runs/${encodeURIComponent(run.id)}/sample-now`, { method: 'POST', body: JSON.stringify(clean ? { prompt: clean } : {}) });
      if (res.ok === false) throw new Error(res.error || '按需采样被拒绝');
      const url = res.sample?.previewUrl || res.previewUrl || res.sample?.localPreviewPath;
      if (url) { const next = appendSampleFromEvent(samplesByRunRef.current.get(run.id) ?? [], { runId: run.id, step: res.sample?.step ?? (getRunMetrics(run).step ?? 0), previewUrl: url, promptIndex: res.sample?.promptIndex, remotePath: res.sample?.remotePath }, host.apiBase, pluginId); samplesByRunRef.current.set(run.id, next); if (selectedRunIdRef.current === run.id) setSamples(next); }
      host.toast('success', '已触发采样', res.message || '正在生成当前步样图');
    } catch (err) { host.toast('error', '采样失败', err instanceof Error ? err.message : String(err)); }
    finally { locksRef.current.sampling = false; setSampling(false); }
  }, [host, pluginId, selectedRun]);

  const onGracefulStop = useCallback(async (): Promise<boolean> => {
    const run = selectedRun; if (!run || locksRef.current.graceful) return false;
    locksRef.current.graceful = true; setGracefulStopping(true);
    try {
      const res = await host.fetchJson<InterventionActionResponse>(`/api/plugins/${pluginId}/runs/${encodeURIComponent(run.id)}/graceful-stop`, { method: 'POST', body: '{}' });
      if (res.ok === false) throw new Error(res.error || '优雅早停失败');
      host.toast('info', '已发送优雅早停指令', res.message || '等待进程落盘并核验当前步权重'); return true;
    } catch (err) { host.toast('error', '优雅早停失败', err instanceof Error ? err.message : String(err)); return false; }
    finally { locksRef.current.graceful = false; setGracefulStopping(false); }
  }, [host, pluginId, selectedRun]);

  const onCancel = useCallback(async (stopSession: boolean): Promise<boolean> => {
    const run = selectedRun; if (!run || locksRef.current.cancelling) return false;
    locksRef.current.cancelling = true; setCancelling(true);
    try {
      const res = await host.fetchJson<InterventionActionResponse>(`/api/plugins/${pluginId}/cancel`, { method: 'POST', body: JSON.stringify({ runId: run.id, stopSession }) });
      if (res.ok === false) throw new Error(res.error || '中止任务失败');
      if (stopSession && res.sessionProtected) host.toast('warning', '已中止训练，云卡已保留', res.protectedReason === 'protected_gpu' ? 'G4 受保护实例禁止自动释放' : '复用云卡已保留');
      else host.toast('info', (res.stopSessionRequested ?? stopSession) ? '正在停训并释放云卡' : '正在停止训练进程（留卡）');
      return true;
    } catch (err) { host.toast('error', '中止失败', err instanceof Error ? err.message : String(err)); return false; }
    finally { locksRef.current.cancelling = false; setCancelling(false); }
  }, [host, pluginId, selectedRun]);

  const onConfirmDrive = useCallback(async () => {
    const run = selectedRun; if (!run || locksRef.current.drive) return;
    locksRef.current.drive = true; setConfirmingDrive(true);
    try { await host.fetchJson(`/api/plugins/${pluginId}/confirm-drive`, { method: 'POST', body: JSON.stringify({ runId: run.id }) }); host.toast('info', '已确认授权', '正在继续挂载 Drive'); }
    catch (err) { host.toast('error', '确认授权失败', err instanceof Error ? err.message : String(err)); }
    finally { locksRef.current.drive = false; setConfirmingDrive(false); }
  }, [host, pluginId, selectedRun]);

  const onReproduceRun = useCallback(async (target?: RunHistoryItem | RunRecord) => {
    const run = target ? ('run' in target ? target.run : target) : selectedRun; if (!run) return;
    try {
      let patch: Record<string, unknown> = run.config ?? {};
      try { const res = await host.fetchJson<RunConfigPatchResponse>(`/api/plugins/${pluginId}/runs/${encodeURIComponent(run.id)}/reproduce`); if (res.ok !== false && (res.wizardPatch || res.config)) patch = res.wizardPatch ?? res.config ?? patch; } catch { /* fallback */ }
      onApplyRunConfig(patch, { mode: 'reproduce', engineId: run.engineId, providerId: run.providerId }); host.toast('success', '已载入历史参数', run.title);
    } catch (err) { host.toast('error', '复现参数失败', err instanceof Error ? err.message : String(err)); }
  }, [host, onApplyRunConfig, pluginId, selectedRun]);

  const onResumeRun = useCallback(async (target?: RunHistoryItem | RunRecord) => {
    const run = target ? ('run' in target ? target.run : target) : selectedRun; if (!run || locksRef.current.resuming) return;
    locksRef.current.resuming = true; setResumingRunId(run.id);
    try {
      const res = await host.fetchJson<RunConfigPatchResponse>(`/api/plugins/${pluginId}/runs/${encodeURIComponent(run.id)}/resume`, { method: 'POST', body: JSON.stringify({ mode: 'resume' }) });
      if (res.ok === false || !res.resumeCheckpointPath) throw new Error(res.error || '当前历史任务不可自动续训或未找到有效的非空模型权重文件');
      onApplyRunConfig(res.wizardPatch ?? res.config ?? run.config ?? {}, { mode: 'resume', resumeCheckpointPath: res.resumeCheckpointPath, engineId: run.engineId, providerId: run.providerId });
      host.toast('success', '已加载最新权重', getCheckpointLabel(res.checkpoint ?? res.resumeCheckpointPath));
    } catch (err) { host.toast('error', '续训初始化失败', err instanceof Error ? err.message : String(err)); }
    finally { locksRef.current.resuming = false; setResumingRunId(null); }
  }, [host, onApplyRunConfig, pluginId, selectedRun]);

  const onDeliveryUpdated = useCallback((updatedRun?: RunRecord, nextDelivery?: RunDeliveryState) => {
    const curId = selectedRunIdRef.current;
    if (updatedRun && curId === updatedRun.id) {
      setSelectedRun(updatedRun);
      const lora = getRunMetrics(updatedRun).deliveryState?.loraFiles;
      if (lora?.length) { deliveredByRunRef.current.set(updatedRun.id, [...lora]); setDeliveredLoraFiles([...lora]); }
    } else if (nextDelivery && curId) {
      setSelectedRun((prev) => (prev && prev.id === curId ? { ...prev, status: nextDelivery.archivedAllRequiredTargets ? 'completed' : prev.status, metrics: { ...prev.metrics, deliveryState: nextDelivery } as RunRecord['metrics'] } : prev));
      if (nextDelivery.loraFiles.length) { deliveredByRunRef.current.set(curId, [...nextDelivery.loraFiles]); setDeliveredLoraFiles([...nextDelivery.loraFiles]); }
    }
    void loadHistory(false);
  }, [loadHistory]);

  const selMetrics = selectedRun ? getRunMetrics(selectedRun) : null;
  const latestCheckpoint = liveCheckpoint || getCheckpointLabel(currentHistoryItem?.latestCheckpoint) || selMetrics?.lastSyncedCheckpoint?.fileName || selMetrics?.latestCheckpoint || null;
  const hasAnyActiveRun = useMemo(() => Boolean((selectedRun && isActiveTrainStatus(selectedRun.status)) || history.some((h) => isActiveTrainStatus(h.run.status))), [history, selectedRun]);
  return {
    selectedRun, logs, samples, history, historyLoading, latestCheckpoint, deliveredLoraFiles, liveDownloadProgress,
    sampling, gracefulStopping, cancelling, confirmingDrive, resumingRunId, hasAnyActiveRun, diagnosticFix, ...capabilities,
    selectRun, loadHistory, onSampleNow, onGracefulStop, onCancel, onConfirmDrive, onReproduceRun, onResumeRun, onDeliveryUpdated,
  };
}
