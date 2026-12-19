import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Play, Square, Sliders, Upload, RefreshCw, AlertTriangle, ExternalLink, CheckCircle2, FolderOpen } from 'lucide-react';
import type { DatasetRecord, PluginClientHost, RunEventRecord, RunRecord, TrainingRecipe } from '@nova/plugin-sdk';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  InspectorDrawer,
  ProgressBar,
  SchemaForm,
  SegmentedControl,
  Select,
  StatusDot,
  Switch,
  TerminalLog,
} from '@nova/ui';

interface EngineCatalogItem {
  id: string;
  displayName: string;
  description: string;
  versionInfo: { repoUrl?: string; pinnedRef: string; mode: string };
  recipes: TrainingRecipe[];
}

const GPU_OPTIONS = [
  { value: 'L4', label: 'L4 · 22.5 GB（推荐性价比）' },
  { value: 'T4', label: 'T4 · 15 GB（轻量）' },
  { value: 'A100', label: 'A100 · 40 / 80 GB（高速）' },
  { value: 'H100', label: 'H100 · 80 GB（旗舰）' },
];

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const [engines, setEngines] = useState<EngineCatalogItem[]>([]);
  const [datasets, setDatasets] = useState<DatasetRecord[]>([]);
  const [engineId, setEngineId] = useState('');
  const [recipeId, setRecipeId] = useState('');
  const [datasetId, setDatasetId] = useState('');
  const [jobName, setJobName] = useState('nova_lora_v1');
  const [triggerWord, setTriggerWord] = useState('');
  const [steps, setSteps] = useState(2000);
  const [learningRate, setLearningRate] = useState(0.0001);
  const [loraRank, setLoraRank] = useState(32);
  const [batchSize, setBatchSize] = useState(1);
  const [gradAccum, setGradAccum] = useState(4);
  const [saveEvery, setSaveEvery] = useState(250);
  const [resolution, setResolution] = useState(1024);
  const [disableSampling, setDisableSampling] = useState(true);
  const [cacheTextEmbeddings, setCacheTextEmbeddings] = useState(false);
  const [resumeCheckpointPath, setResumeCheckpointPath] = useState('');
  const [extraConfig, setExtraConfig] = useState<Record<string, unknown>>({});

  const [hardware, setHardware] = useState('L4');
  const [minVramGb, setMinVramGb] = useState(0);
  const [useDrive, setUseDrive] = useState(false);
  const [autoStopOnFinish, setAutoStopOnFinish] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(false);

  const [activeRun, setActiveRun] = useState<RunRecord | null>(null);
  const [logs, setLogs] = useState<RunEventRecord[]>([]);
  const [starting, setStarting] = useState(false);
  const [updateMsg, setUpdateMsg] = useState('');
  const recipeFileRef = useRef<HTMLInputElement>(null);

  const loadCatalog = useCallback(async () => {
    try {
      const res = await host.fetchJson<{ engines: EngineCatalogItem[]; datasets: DatasetRecord[] }>(
        `/api/plugins/${pluginId}/catalog`,
      );
      setEngines(res.engines);
      setDatasets(res.datasets);
      if (!engineId && res.engines[0]) {
        setEngineId(res.engines[0].id);
        const firstRec = res.engines[0].recipes[0];
        if (firstRec) applyRecipe(firstRec);
      }
      if (!datasetId && res.datasets[0]) {
        setDatasetId(res.datasets[0].id);
      }
    } catch (err) {
      host.toast('error', '加载炼丹目录失败', err instanceof Error ? err.message : String(err));
    }
  }, [host, pluginId, engineId, datasetId]);

  const applyRecipe = (rec: TrainingRecipe) => {
    setRecipeId(rec.id);
    const c = rec.defaultConfig;
    if (typeof c.steps === 'number') setSteps(c.steps);
    if (typeof c.learningRate === 'number') setLearningRate(c.learningRate);
    if (typeof c.loraRank === 'number') setLoraRank(c.loraRank);
    if (typeof c.batchSize === 'number') setBatchSize(c.batchSize);
    if (typeof c.gradAccum === 'number') setGradAccum(c.gradAccum);
    if (typeof c.saveEvery === 'number') setSaveEvery(c.saveEvery);
    if (typeof c.resolution === 'number') setResolution(c.resolution);
    if (typeof c.disableSampling === 'boolean') setDisableSampling(c.disableSampling);
    if (typeof c.cacheTextEmbeddings === 'boolean') setCacheTextEmbeddings(c.cacheTextEmbeddings);
    setExtraConfig({ ...c });
  };

  useEffect(() => {
    void loadCatalog();
    // Restore latest active train run if exists
    host
      .fetchJson<{ runs: RunRecord[] }>('/api/core/runs?kind=train&limit=1')
      .then((res) => {
        const latest = res.runs[0];
        if (latest) {
          setActiveRun(latest);
          host
            .fetchJson<{ logs: RunEventRecord[] }>(`/api/core/runs/${latest.id}/logs?limit=400`)
            .then((l) => setLogs(l.logs))
            .catch(() => {});
        }
      })
      .catch(() => {});
  }, [host, loadCatalog]);

  useEffect(() => {
    return host.subscribe((ev) => {
      if (ev.type === 'run.updated' && ev.run.pluginId === pluginId) {
        setActiveRun(ev.run);
      } else if (ev.type === 'run.log' && activeRun && ev.runId === activeRun.id) {
        setLogs((prev) => [...prev.slice(-399), ev.entry]);
      } else if (ev.type === 'dataset.changed') {
        void loadCatalog();
      }
    });
  }, [host, pluginId, activeRun, loadCatalog]);

  const currentEngine = useMemo(() => engines.find((e) => e.id === engineId) ?? null, [engines, engineId]);
  const currentRecipe = useMemo(
    () => currentEngine?.recipes.find((r) => r.id === recipeId) ?? currentEngine?.recipes[0] ?? null,
    [currentEngine, recipeId],
  );

  const estimate = useMemo(() => {
    const secPerStep = currentRecipe?.estimatedSecPerStepL4 ?? 7.5;
    const mult = hardware === 'A100' ? 0.45 : hardware === 'H100' ? 0.25 : hardware === 'T4' ? 1.8 : 1.0;
    const rate = hardware === 'A100' ? 6.5 : hardware === 'H100' ? 12.0 : hardware === 'T4' ? 1.17 : 1.96;
    const hours = (steps * secPerStep * mult) / 3600;
    return { hours: hours.toFixed(1), cu: (hours * rate).toFixed(1), rate };
  }, [currentRecipe, steps, hardware]);

  const handleStart = async () => {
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
          engineId,
          recipeId: currentRecipe?.id || recipeId,
          datasetId,
          hardware,
          minVramMib: Math.round(minVramGb * 1024),
          useDrive,
          autoStopOnFinish,
          triggerWord,
          steps,
          learningRate,
          loraRank,
          batchSize,
          gradAccum,
          saveEvery,
          resolution,
          disableSampling,
          cacheTextEmbeddings,
          resumeCheckpointPath: resumeCheckpointPath.trim() || undefined,
          extraConfig,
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
    if (!activeRun) return;
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ runId: activeRun.id, stopSession }),
      });
      host.toast('info', stopSession ? '正在停止训练并释放云卡' : '正在停止训练进程（保留云卡）');
    } catch (err) {
      host.toast('error', '中止失败', err instanceof Error ? err.message : String(err));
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
      const res = await host.fetchJson<{ message: string }>(`/api/plugins/${engineId}/check-update`);
      setUpdateMsg(res.message);
      host.toast('info', '训练器上游版本检查', res.message);
    } catch {
      host.toast('info', '该引擎无需远端上游版本检查');
    }
  };

  const isRunning = Boolean(
    activeRun && ['grabbing', 'mounting', 'awaiting_auth', 'uploading', 'installing', 'running', 'finishing'].includes(activeRun.status),
  );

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
          <Button variant="secondary" onClick={() => recipeFileRef.current?.click()}>
            <Upload className="w-3.5 h-3.5" />
            导入 JSON 配方
          </Button>
          <Button variant="secondary" onClick={() => setInspectorOpen(true)}>
            <Sliders className="w-3.5 h-3.5" />
            高级参数 Inspector
          </Button>
          <Button variant="primary" disabled={starting || isRunning} onClick={handleStart}>
            <Play className="w-3.5 h-3.5" />
            {starting ? '启动中...' : '开始云端炼丹'}
          </Button>
        </div>
      </div>

      {/* Core Minimalist Configuration Grid (6 essential controls on primary surface) */}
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
                <Button variant="secondary" onClick={() => host.navigate('/p/nova.dataset-studio')}>
                  管理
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
                <Input type="number" value={steps} onChange={(e) => setSteps(Number(e.target.value) || 100)} />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium">LoRA Rank</label>
                <Input type="number" value={loraRank} onChange={(e) => setLoraRank(Number(e.target.value) || 16)} />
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

        {/* Cloud GPU & Pre-flight Estimator Card */}
        <Card elevated>
          <CardHeader>
            <CardTitle>云端算力与预估</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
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
              <Switch checked={useDrive} onChange={setUseDrive} label="挂载 Google Drive（默认关）" />
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Live SSE Training Monitor */}
      {activeRun ? (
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
                <Button variant="secondary" size="sm" onClick={() => handleCancel(false)}>
                  <Square className="w-3 h-3" />
                  仅停训练（留卡）
                </Button>
                <Button variant="danger" size="sm" onClick={() => handleCancel(true)}>
                  <Square className="w-3 h-3" />
                  停训并释放云卡
                </Button>
              </div>
            ) : null}
          </CardHeader>
          <CardContent className="space-y-4">
            {activeRun.metrics.authUrl ? (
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
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() =>
                      host.fetchJson(`/api/plugins/${pluginId}/confirm-drive`, {
                        method: 'POST',
                        body: JSON.stringify({ runId: activeRun.id }),
                      })
                    }
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    我已完成授权，继续挂载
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
      ) : null}

      {/* Apple Right-side Inspector Drawer for Progressive Disclosure */}
      <InspectorDrawer
        open={inspectorOpen}
        title="高级训练参数 (Inspector)"
        subtitle={currentRecipe?.name}
        onClose={() => setInspectorOpen(false)}
      >
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-xs font-medium">学习率 (LR)</label>
              <Input type="number" step="0.00001" value={learningRate} onChange={(e) => setLearningRate(Number(e.target.value))} />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">分辨率</label>
              <Input type="number" value={resolution} onChange={(e) => setResolution(Number(e.target.value) || 1024)} />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Batch Size</label>
              <Input type="number" value={batchSize} onChange={(e) => setBatchSize(Number(e.target.value) || 1)} />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">梯度累积</label>
              <Input type="number" value={gradAccum} onChange={(e) => setGradAccum(Number(e.target.value) || 1)} />
            </div>
            <div className="space-y-1 col-span-2">
              <label className="text-xs font-medium">保存间隔 (Save Every Steps)</label>
              <Input type="number" value={saveEvery} onChange={(e) => setSaveEvery(Number(e.target.value) || 250)} />
            </div>
          </div>

          <div className="space-y-2.5 pt-1">
            <Switch checked={disableSampling} onChange={setDisableSampling} label="关闭中途采样图 (disable_sampling)" />
            <Switch checked={cacheTextEmbeddings} onChange={setCacheTextEmbeddings} label="缓存文本嵌入防 OOM (cache_text_embeddings)" />
          </div>

          <div className="space-y-1.5 pt-2" style={{ borderTop: '1px solid var(--nova-border)' }}>
            <label className="text-xs font-medium">断点续训检查点（选填 `.safetensors`）</label>
            <div className="flex gap-2">
              <Input
                value={resumeCheckpointPath}
                onChange={(e) => setResumeCheckpointPath(e.target.value)}
                placeholder="选填本机检查点文件路径"
                className="font-mono"
              />
              <Button
                variant="secondary"
                onClick={async () => {
                  const f = await host.pickFile({ title: '选择续训检查点', extensions: ['safetensors', 'pt'] });
                  if (f) setResumeCheckpointPath(f);
                }}
              >
                <FolderOpen className="w-3.5 h-3.5" />
              </Button>
            </div>
          </div>

          {currentRecipe?.advancedFields.length ? (
            <div className="pt-2" style={{ borderTop: '1px solid var(--nova-border)' }}>
              <div className="text-xs font-semibold mb-3">引擎专属扩展参数</div>
              <SchemaForm
                fields={currentRecipe.advancedFields}
                values={extraConfig}
                onChange={(k, v) => setExtraConfig((prev) => ({ ...prev, [k]: v }))}
              />
            </div>
          ) : null}
        </div>
      </InspectorDrawer>
    </div>
  );
};

export default { Page };
