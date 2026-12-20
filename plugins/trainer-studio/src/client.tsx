import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Play, Sliders, Upload, RefreshCw, AlertTriangle } from 'lucide-react';
import type { DatasetRecord, PluginClientHost, RunEventRecord, RunRecord, TrainingRecipe } from '@nova/plugin-sdk';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  SegmentedControl,
  Select,
  Switch,
} from '@nova/ui';
import { TrainerInspector, type TrainerAdvancedState } from './TrainerInspector.js';
import { ACTIVE_TRAIN_STATUSES, TrainerRunPanel } from './TrainerRunPanel.js';

interface EngineCatalogItem {
  id: string;
  displayName: string;
  description: string;
  versionInfo: { repoUrl?: string; pinnedRef: string; mode: string };
  recipes: TrainingRecipe[];
  supportsUpdateCheck?: boolean;
}

interface ProviderCatalogItem {
  id: string;
  displayName: string;
  supportsStorageMount?: boolean;
  supportsDirTransfer?: boolean;
}

type DatasetCatalogItem = DatasetRecord & { providerId?: string };

const GPU_OPTIONS = [
  { value: 'L4', label: 'L4 · 22.5 GB（推荐性价比）' },
  { value: 'T4', label: 'T4 · 15 GB（轻量）' },
  { value: 'A100', label: 'A100 · 40 / 80 GB（高速）' },
  { value: 'H100', label: 'H100 · 80 GB（旗舰）' },
];

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const [engines, setEngines] = useState<EngineCatalogItem[]>([]);
  const [datasets, setDatasets] = useState<DatasetCatalogItem[]>([]);
  const [providers, setProviders] = useState<ProviderCatalogItem[]>([]);
  const [datasetManagePath, setDatasetManagePath] = useState<string | null>(null);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [providerId, setProviderId] = useState('');
  const [engineId, setEngineId] = useState('');
  const [recipeId, setRecipeId] = useState('');
  const [datasetId, setDatasetId] = useState('');
  const [jobName, setJobName] = useState('nova_lora_v1');
  const [triggerWord, setTriggerWord] = useState('');
  const [steps, setSteps] = useState(2000);
  const [loraRank, setLoraRank] = useState(32);

  const [adv, setAdv] = useState<TrainerAdvancedState>({
    learningRate: 0.0001,
    resolution: 1024,
    batchSize: 1,
    gradAccum: 4,
    saveEvery: 250,
    disableSampling: true,
    cacheTextEmbeddings: false,
    resumeCheckpointPath: '',
    driveSubdir: 'ai-toolkit',
    retryIntervalSec: 15,
    maxAttempts: 20,
    extraConfig: {},
  });

  const [hardware, setHardware] = useState('L4');
  const [minVramGb, setMinVramGb] = useState(0);
  const [reuseSession, setReuseSession] = useState('');
  const [useDrive, setUseDrive] = useState(false);
  const [autoStopOnFinish, setAutoStopOnFinish] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(false);

  const [activeRun, setActiveRun] = useState<RunRecord | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  activeRunIdRef.current = activeRun?.id ?? null;

  const [logs, setLogs] = useState<RunEventRecord[]>([]);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [updateMsg, setUpdateMsg] = useState('');
  const recipeFileRef = useRef<HTMLInputElement>(null);
  const engineIdRef = useRef(engineId);
  engineIdRef.current = engineId;

  const applyRecipe = useCallback((rec: TrainingRecipe) => {
    setRecipeId(rec.id);
    const c = rec.defaultConfig;
    if (typeof c.steps === 'number') setSteps(c.steps);
    if (typeof c.loraRank === 'number') setLoraRank(c.loraRank);
    setAdv((prev) => ({
      ...prev,
      learningRate: typeof c.learningRate === 'number' ? c.learningRate : prev.learningRate,
      batchSize: typeof c.batchSize === 'number' ? c.batchSize : prev.batchSize,
      gradAccum: typeof c.gradAccum === 'number' ? c.gradAccum : prev.gradAccum,
      saveEvery: typeof c.saveEvery === 'number' ? c.saveEvery : prev.saveEvery,
      resolution: typeof c.resolution === 'number' ? c.resolution : prev.resolution,
      disableSampling: typeof c.disableSampling === 'boolean' ? c.disableSampling : prev.disableSampling,
      cacheTextEmbeddings: typeof c.cacheTextEmbeddings === 'boolean' ? c.cacheTextEmbeddings : prev.cacheTextEmbeddings,
      extraConfig: { ...c },
    }));
  }, []);

  const loadCatalog = useCallback(async () => {
    try {
      const res = await host.fetchJson<{
        engines: EngineCatalogItem[];
        datasets: DatasetCatalogItem[];
        providers: ProviderCatalogItem[];
        datasetManagePath?: string | null;
      }>(`/api/plugins/${pluginId}/catalog`);
      setEngines(res.engines);
      setDatasets(res.datasets);
      setProviders(res.providers ?? []);
      setDatasetManagePath(res.datasetManagePath ?? null);
      setCatalogLoaded(true);
      setProviderId((prev) =>
        prev && (res.providers ?? []).some((p) => p.id === prev) ? prev : res.providers?.[0]?.id || '',
      );
      const curEngineId = engineIdRef.current;
      if (!curEngineId || !res.engines.some((e) => e.id === curEngineId)) {
        const first = res.engines[0];
        setEngineId(first?.id || '');
        if (first?.recipes[0]) applyRecipe(first.recipes[0]);
      }
      setDatasetId((prev) => (prev && res.datasets.some((d) => d.id === prev) ? prev : res.datasets[0]?.id || ''));
    } catch (err) {
      host.toast('error', '加载炼丹目录失败', err instanceof Error ? err.message : String(err));
    }
  }, [host, pluginId, applyRecipe]);

  // Load catalog and restore latest train run ONLY ONCE on mount (never clobbering activeRun on select changes!)
  useEffect(() => {
    let cancelled = false;
    void loadCatalog();
    host
      .fetchJson<{ runs: RunRecord[] }>(`/api/core/runs?kind=train&pluginId=${encodeURIComponent(pluginId)}&limit=1`)
      .then((res) => {
        if (cancelled) return;
        const latest = res.runs[0];
        if (latest) {
          setActiveRun((prev) => (!prev || latest.startedAt >= prev.startedAt ? latest : prev));
          host
            .fetchJson<{ logs: RunEventRecord[] }>(`/api/core/runs/${encodeURIComponent(latest.id)}/logs?limit=400`)
            .then((l) => {
              if (!cancelled && (!activeRunIdRef.current || activeRunIdRef.current === latest.id)) {
                setLogs(l.logs);
              }
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [host, pluginId, loadCatalog]);

  // Stable SSE subscription using activeRunIdRef (never re-subscribes on every metric tick!)
  useEffect(() => {
    return host.subscribe((ev) => {
      if (ev.type === 'run.updated' && ev.run.pluginId === pluginId) {
        setActiveRun((prev) => (!prev || ev.run.id === prev.id || ev.run.startedAt >= prev.startedAt ? ev.run : prev));
      } else if (ev.type === 'run.log' && activeRunIdRef.current && ev.runId === activeRunIdRef.current) {
        setLogs((prev) => [...prev.slice(-399), ev.entry]);
      } else if (ev.type === 'dataset.changed' || ev.type === 'plugin.changed') {
        void loadCatalog();
      }
    });
  }, [host, pluginId, loadCatalog]);

  const currentProvider = useMemo(() => providers.find((p) => p.id === providerId) ?? providers[0] ?? null, [providers, providerId]);
  const currentEngine = useMemo(() => engines.find((e) => e.id === engineId) ?? null, [engines, engineId]);
  const currentRecipe = useMemo(
    () => currentEngine?.recipes.find((r) => r.id === recipeId) ?? currentEngine?.recipes[0] ?? null,
    [currentEngine, recipeId],
  );
  const currentDataset = useMemo(() => datasets.find((d) => d.id === datasetId) ?? null, [datasets, datasetId]);
  const missingDeps: string[] = [];
  if (catalogLoaded && providers.length === 0) missingDeps.push('云端算力插件');
  if (catalogLoaded && engines.length === 0) missingDeps.push('训练器引擎插件');
  if (catalogLoaded && !datasetManagePath && datasets.length === 0) missingDeps.push('数据集插件');

  const estimate = useMemo(() => {
    const secPerStep = currentRecipe?.estimatedSecPerStepL4 ?? 7.5;
    const mult = hardware === 'A100' ? 0.45 : hardware === 'H100' ? 0.25 : hardware === 'T4' ? 1.8 : 1.0;
    const rate = hardware === 'A100' ? 9.59 : hardware === 'H100' ? 18.05 : hardware === 'T4' ? 1.07 : 1.54;
    const hours = (steps * secPerStep * mult) / 3600;
    return { hours: hours.toFixed(1), cu: (hours * rate).toFixed(1), rate };
  }, [currentRecipe, steps, hardware]);

  const handleStart = async () => {
    if (providers.length === 0) {
      host.toast('warning', '请先在插件中心启用至少一个云端算力插件');
      return;
    }
    if (engines.length === 0 || !engineId) {
      host.toast('warning', '请先在插件中心启用至少一个训练器引擎插件');
      return;
    }
    if (!datasetId) {
      host.toast('warning', '请先选择或导入一个数据集');
      return;
    }
    setStarting(true);
    setLogs([]);
    try {
      const res = await host.fetchJson<{ run: RunRecord }>(`/api/plugins/${pluginId}/start`, {
        method: 'POST',
        body: JSON.stringify({
          jobName,
          providerId: providerId || undefined,
          engineId,
          recipeId: currentRecipe?.id || recipeId,
          datasetId,
          datasetProviderId: currentDataset?.providerId,
          hardware,
          minVramMib: Math.round(minVramGb * 1024),
          reuseSession: reuseSession.trim() || undefined,
          retryIntervalSec: adv.retryIntervalSec,
          maxAttempts: adv.maxAttempts,
          useDrive: Boolean(useDrive && currentProvider?.supportsStorageMount),
          driveSubdir: adv.driveSubdir.trim() || 'ai-toolkit',
          autoStopOnFinish,
          triggerWord,
          steps,
          learningRate: adv.learningRate,
          loraRank,
          batchSize: adv.batchSize,
          gradAccum: adv.gradAccum,
          saveEvery: adv.saveEvery,
          resolution: adv.resolution,
          disableSampling: adv.disableSampling,
          cacheTextEmbeddings: adv.cacheTextEmbeddings,
          resumeCheckpointPath: adv.resumeCheckpointPath.trim() || undefined,
          extraConfig: adv.extraConfig,
        }),
      });
      setActiveRun(res.run);
      host.toast('success', '云端炼丹任务已启动', res.run.title);
    } catch (err) {
      host.toast('error', '启动训练失败', err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  const handleCancel = async (stopSession: boolean) => {
    if (!activeRun || cancelling) return;
    setCancelling(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ runId: activeRun.id, stopSession }),
      });
      host.toast('info', stopSession ? '正在停止训练并释放云卡' : '正在停止训练进程（保留云卡）');
    } catch (err) {
      host.toast('error', '中止失败', err instanceof Error ? err.message : String(err));
    } finally {
      setCancelling(false);
    }
  };

  const handleImportRecipe = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const json = JSON.parse(await file.text()) as Record<string, unknown>;
      await host.fetchJson(`/api/plugins/${pluginId}/recipes/import`, {
        method: 'POST',
        body: JSON.stringify({ ...json, engineId: json.engineId || engineId }),
      });
      host.toast('success', 'JSON 配方热导入成功');
      await loadCatalog();
    } catch (err) {
      host.toast('error', '导入配方失败', err instanceof Error ? err.message : String(err));
    }
  };

  const handleCheckUpdate = async () => {
    if (!engineId) return;
    try {
      const res = await host.fetchJson<{ message: string }>(
        `/api/plugins/${pluginId}/engines/${encodeURIComponent(engineId)}/check-update`,
        { method: 'POST', body: '{}' },
      );
      setUpdateMsg(res.message);
      host.toast('info', '训练器上游版本检查', res.message);
    } catch {
      host.toast('info', '该引擎无需远端上游版本检查');
    }
  };

  const isRunning = Boolean(activeRun && ACTIVE_TRAIN_STATUSES.includes(activeRun.status));
  const canStart = !starting && !isRunning && providers.length > 0 && engines.length > 0 && Boolean(datasetId);

  return (
    <div className="max-w-6xl mx-auto px-7 py-7 space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">云端炼丹工坊</h1>
          <p className="text-[13px] mt-1" style={{ color: 'var(--nova-text-secondary)' }}>
            训练器插件化可随时替换更新 · 高级超参收纳于右侧 Inspector 抽屉 · 重启客户端自动重附着云端进度
          </p>
        </div>
        <div className="flex items-center gap-2">
          <input ref={recipeFileRef} type="file" accept=".json" className="hidden" onChange={handleImportRecipe} />
          <Button variant="secondary" disabled={engines.length === 0} onClick={() => recipeFileRef.current?.click()}>
            <Upload className="w-3.5 h-3.5" />
            导入 JSON 配方
          </Button>
          <Button variant="secondary" onClick={() => setInspectorOpen(true)}>
            <Sliders className="w-3.5 h-3.5" />
            高级参数 Inspector
          </Button>
          <Button variant="primary" disabled={!canStart} onClick={handleStart}>
            <Play className="w-3.5 h-3.5" />
            {starting ? '启动中...' : '开始云端炼丹'}
          </Button>
        </div>
      </div>

      {missingDeps.length > 0 ? (
        <div
          style={{ background: 'rgba(255,149,0,0.1)', border: '1px solid rgba(255,149,0,0.3)', color: 'var(--nova-amber)' }}
          className="rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 flex-shrink-0" />
            <span>
              当前缺少必需的协同插件：<strong>{missingDeps.join('、')}</strong>，请前往插件中心启用或安装后再开始训练。
            </span>
          </div>
          <Button variant="secondary" size="sm" onClick={() => host.navigate('/plugins')}>
            前往插件中心
          </Button>
        </div>
      ) : null}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Card elevated className="lg:col-span-2">
          <CardHeader>
            <CardTitle>核心训练配置</CardTitle>
            {currentEngine ? (
              <div className="flex items-center gap-2">
                <Badge tone="neutral">版本：{currentEngine.versionInfo.pinnedRef}</Badge>
                <Button variant="ghost" size="sm" onClick={handleCheckUpdate}>
                  <RefreshCw className="w-3 h-3" />
                  检查上游更新
                </Button>
              </div>
            ) : null}
          </CardHeader>
          <CardContent className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="text-xs font-medium">1. 训练器引擎（可插拔替换）</label>
              <Select
                value={engineId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setEngineId(nextId);
                  const eng = engines.find((x) => x.id === nextId);
                  if (eng?.recipes[0]) applyRecipe(eng.recipes[0]);
                }}
              >
                {engines.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.displayName}
                  </option>
                ))}
              </Select>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium">2. 模型配方（支持热导入 JSON）</label>
              <Select
                value={currentRecipe?.id || ''}
                onChange={(e) => {
                  const rec = currentEngine?.recipes.find((r) => r.id === e.target.value);
                  if (rec) applyRecipe(rec);
                }}
              >
                {(currentEngine?.recipes ?? []).map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </Select>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium">3. 数据集</label>
              <div className="flex gap-2">
                <Select value={datasetId} onChange={(e) => setDatasetId(e.target.value)}>
                  <option value="">-- 请选择数据集 --</option>
                  {datasets.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name} ({d.fileCount} 文件)
                    </option>
                  ))}
                </Select>
                <Button variant="secondary" onClick={() => host.navigate(datasetManagePath || '/plugins')}>
                  {datasetManagePath ? '管理' : '去启用'}
                </Button>
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium">4. 任务名称</label>
              <Input value={jobName} onChange={(e) => setJobName(e.target.value)} placeholder="anima_style_v1" />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium">5. 触发词（选填）</label>
              <Input value={triggerWord} onChange={(e) => setTriggerWord(e.target.value)} placeholder="ohwx style" />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-xs font-medium">总步数 (Steps)</label>
                <Input
                  type="number"
                  min={1}
                  value={steps}
                  onChange={(e) => {
                    const n = Math.round(Number(e.target.value));
                    setSteps(Number.isFinite(n) && n >= 1 ? n : 100);
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium">LoRA Rank</label>
                <Input
                  type="number"
                  min={1}
                  value={loraRank}
                  onChange={(e) => {
                    const n = Math.round(Number(e.target.value));
                    setLoraRank(Number.isFinite(n) && n >= 1 ? n : 16);
                  }}
                />
              </div>
            </div>

            {updateMsg ? (
              <div className="sm:col-span-2 text-xs px-3 py-2 rounded-xl" style={{ background: 'var(--nova-surface)' }}>
                {updateMsg}
              </div>
            ) : null}

            {(currentRecipe?.warnings ?? []).map((w, idx) => (
              <div
                key={idx}
                style={{ background: 'rgba(255,149,0,0.09)', color: 'var(--nova-amber)' }}
                className="sm:col-span-2 rounded-xl px-3.5 py-2.5 text-xs flex items-start gap-2"
              >
                <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
                <span>{w}</span>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card elevated>
          <CardHeader>
            <CardTitle>云端算力与预估</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3.5">
            {providers.length > 1 ? (
              <div className="space-y-1.5">
                <label className="text-xs font-medium">算力引擎</label>
                <Select value={providerId} onChange={(e) => setProviderId(e.target.value)}>
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.displayName}
                    </option>
                  ))}
                </Select>
              </div>
            ) : null}

            <div className="space-y-1.5">
              <label className="text-xs font-medium">目标显卡</label>
              <Select value={hardware} onChange={(e) => setHardware(e.target.value)}>
                {GPU_OPTIONS.map((g) => (
                  <option key={g.value} value={g.value}>
                    {g.label}
                  </option>
                ))}
              </Select>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium">复用已有会话（留空则自动抢新卡）</label>
              <Input
                value={reuseSession}
                onChange={(e) => setReuseSession(e.target.value)}
                placeholder="选填：已有会话名（复用时不自动停卡）"
                className="font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium">最小显存门槛（GB，0 = 不限）</label>
              <SegmentedControl
                value={String(minVramGb)}
                onChange={(v) => setMinVramGb(Number(v))}
                options={[
                  { value: '0', label: '不限' },
                  { value: '22', label: '22 GB' },
                  { value: '40', label: '40 GB' },
                  { value: '75', label: '75 GB' },
                ]}
              />
            </div>

            <div
              style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }}
              className="rounded-xl p-3 space-y-1.5 text-xs tabular-nums"
            >
              <div className="flex justify-between">
                <span style={{ color: 'var(--nova-text-secondary)' }}>预估耗时</span>
                <span className="font-semibold">≈ {estimate.hours} 小时</span>
              </div>
              <div className="flex justify-between">
                <span style={{ color: 'var(--nova-text-secondary)' }}>预估消耗</span>
                <span className="font-semibold">≈ {estimate.cu} CU（{estimate.rate} CU/h）</span>
              </div>
            </div>

            <div className="space-y-2.5 pt-1">
              <Switch checked={autoStopOnFinish} onChange={setAutoStopOnFinish} label="落盘确认后自动停卡" />
              <Switch
                checked={Boolean(useDrive && currentProvider?.supportsStorageMount)}
                disabled={!currentProvider?.supportsStorageMount}
                onChange={setUseDrive}
                label={
                  currentProvider && !currentProvider.supportsStorageMount
                    ? '当前算力插件不支持云盘挂载'
                    : '挂载云端持久化存储（默认关）'
                }
              />
            </div>
          </CardContent>
        </Card>
      </div>

      {activeRun ? (
        <TrainerRunPanel
          host={host}
          pluginId={pluginId}
          activeRun={activeRun}
          logs={logs}
          cancelling={cancelling}
          onCancel={handleCancel}
        />
      ) : null}

      <TrainerInspector
        open={inspectorOpen}
        onClose={() => setInspectorOpen(false)}
        host={host}
        recipe={currentRecipe}
        state={adv}
        onChange={(k, v) => setAdv((prev) => ({ ...prev, [k]: v }))}
      />
    </div>
  );
};

export default { Page };
