import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Download, Globe, HardDrive, Loader2, Plus, RefreshCw, Search, ShieldCheck, Trash2, XCircle } from 'lucide-react';
import type { ModelAssetRole, PluginClientHost } from '@stelaxis/plugin-sdk';
import { useDraftGuard, Badge, Button, Card, CardContent, EmptyState, ErrorState, Input, Modal, Select, Skeleton, Switch, Tabs } from '@stelaxis/ui';
import {CatalogBrowser} from './CatalogBrowser.js';
import {TransferTab} from './TransferTab.js';
import {ArtifactsTab} from './ArtifactsTab.js';
import { CacheTab, fmtBytes } from './CacheTab.js';
import { SourceFavoriteActions, useFavoriteTargets } from './SourceFavoriteActions.js';
import { EMPTY_FORM, validateDraft, type DraftForm } from './sourceDraft.js';
import type { CheckAccessResponse, CloudSourceType, CreateSourceResponse, ListedModelSource, ListSourcesResponse, ModelSourceCategory, ModelSourceEntry, SourceProviderStatus } from './types.js';

const DEFAULT_HF_ENDPOINT = 'https://huggingface.co';
const HF_MIRROR_ENDPOINT = 'https://hf-mirror.com';
const CATEGORY_LABELS: Record<ModelSourceCategory, string> = { base_model: '底模', vae: 'VAE', lora: 'LoRA', text_encoder: '文本编码器', controlnet: 'ControlNet', other: '其他' };
const SOURCE_LABELS: Record<CloudSourceType, string> = { huggingface: 'HuggingFace', modelscope: 'ModelScope', civitai: 'Civitai', direct_url: '直链' };
const ROLE_LABELS: Record<ModelAssetRole, string> = { transformer: 'Transformer', unet: 'UNet', vae: 'VAE', text_encoder: 'Text Encoder', text_encoder_2: 'Text Encoder 2', lora_base: 'LoRA', repo: '完整仓库', auxiliary: '辅助文件' };
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const renderOptions = (map: Record<string, string>) => Object.entries(map).map(([k, v]) => <option key={k} value={k}>{v}</option>);
const Field: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => <div className="space-y-1"><label className="text-xs font-medium">{label}</label>{children}</div>;

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const favoriteTargets = useFavoriteTargets(host);
  const [tab, setTab] = useState('sources');
  const [sources, setSources] = useState<ListedModelSource[]>([]);
  const [status, setStatus] = useState<SourceProviderStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [category, setCategory] = useState('all');
  const [query, setQuery] = useState('');
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [forceRefresh,setForceRefresh]=useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [form, setForm] = useState<DraftForm>(EMPTY_FORM);
  const [formTouched, setFormTouched] = useState(false);
  const [deleting, setDeleting] = useState<ModelSourceEntry | null>(null);
  const [accessMap, setAccessMap] = useState<Record<string, CheckAccessResponse>>({});
  const [cacheRefreshSeq, setCacheRefreshSeq] = useState(0);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const sourceRequest = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const patchForm = (patch: Partial<DraftForm>) => { setFormTouched(true); setForm((prev) => ({ ...prev, ...patch })); };
  const discard = () => { setForm(EMPTY_FORM); setFormTouched(false); setAddOpen(false); };
  const guard = useDraftGuard(addOpen, [{ ...form, repoOrUrl: Boolean(form.repoOrUrl) }], discard, busyKey === 'create');
  const openAddModal = () => { setForm(EMPTY_FORM); setFormTouched(false); setAddOpen(true); };

  const loadSources = useCallback(async () => {
    if (host.isPluginActive?.(pluginId) === false) return;
    sourceRequest.current?.abort();
    const ctrl = new AbortController();
    sourceRequest.current = ctrl;
    try {
      const res = await host.fetchJson<ListSourcesResponse>(`/api/plugins/${pluginId}/sources`, { signal: ctrl.signal });
      if (ctrl.signal.aborted || host.isPluginActive?.(pluginId) === false) return;
      setSources(res.sources); setStatus(res.status); setLoadError(null);
      setSelectedSessionId((prev) => (prev ? (res.status.activeSessions.some(s=>s.id===prev)?prev:'') : res.status.activeSessions.length===1?res.status.activeSessions[0]!.id:''));
    } catch (err) { if (!ctrl.signal.aborted) setLoadError(errMsg(err)); }
  }, [host, pluginId]);

  useEffect(() => {
    let refresh: ReturnType<typeof setTimeout> | undefined;
    void loadSources();
    const unsubscribe = host.subscribe((ev) => {
      if (ev.type === 'storage.download.progress') {
        if (ev.progress.stage === 'done' && ev.progress.cacheHit) setCacheRefreshSeq((n) => n + 1);
      } else if (ev.type === 'storage.cache.changed') {
        setCacheRefreshSeq((n) => n + 1);
        clearTimeout(refresh);
        refresh=setTimeout(()=>void loadSources(),200);
      }
      else if (ev.type === 'plugin.changed' || ev.type === 'compute.changed' || (ev.type === 'settings.changed' && ev.scope === pluginId)) {
        clearTimeout(refresh);
        if (ev.type === 'plugin.changed' && !ev.plugins.some((p) => p.manifest.id === pluginId && p.status === 'active')) { sourceRequest.current?.abort(); return; }
        refresh = setTimeout(() => { void loadSources(); setCacheRefreshSeq((n) => n + 1); }, 200);
      }
    });
    return () => { clearTimeout(refresh); sourceRequest.current?.abort(); unsubscribe(); };
  }, [host, loadSources, pluginId]);

  const runExclusive = async (key: string, fn: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusyKey(key);
    try { await fn(); } finally { busyRef.current = false; setBusyKey(null); }
  };

  const formError = useMemo(() => validateDraft(form), [form]);
  const filteredSources = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sources.filter((e) => (category === 'all' || e.category === category) && (!q || [e.id, e.name, e.repoOrUrl, e.filename ?? '', ...e.tags].join(' ').toLowerCase().includes(q)));
  }, [sources, category, query]);
  const usingMirror = status?.usingMirror ?? false;
  const activeSessions = status?.activeSessions ?? [];
  const canDownload = Boolean(status?.computeAvailable && activeSessions.some(s=>s.id===selectedSessionId));
  const isBusy = busyKey !== null;

  const handleToggleMirror = (next: boolean) => runExclusive('mirror', async () => {
    try {
      await host.fetchJson(`/api/core/settings/${encodeURIComponent(pluginId)}`, { method: 'PUT', body: JSON.stringify({ hfEndpoint: next ? HF_MIRROR_ENDPOINT : DEFAULT_HF_ENDPOINT }) });
      host.toast('success', next ? '已切换至 HF 国内镜像' : '已切换回 HuggingFace 官方源');
      await loadSources();
    } catch (err) { host.toast('error', '切换镜像失败', errMsg(err)); }
  });

  const handleCreate = () => (formError ? setFormTouched(true) : runExclusive('create', async () => {
    try {
      const tags = form.tags.split(/[,，]/).map((t) => t.trim()).filter(Boolean).slice(0, 12);
      const res = await host.fetchJson<CreateSourceResponse>(`/api/plugins/${pluginId}/sources`, {
        method: 'POST', body: JSON.stringify({ id: form.id.trim() || undefined, name: form.name.trim(), category: form.category, role: form.role, sourceType: form.sourceType, repoOrUrl: form.repoOrUrl.trim(), revision: form.revision.trim() || undefined, filename: form.filename.trim() || undefined, approxBytes: form.approxBytes.trim() ? Number(form.approxBytes) : undefined, fileCount: form.fileCount.trim() ? Number(form.fileCount) : undefined, precision: form.precision || undefined, architecture: form.architecture || undefined, sha256: form.sha256.trim() || undefined, requiresAuth: form.requiresAuth, tags }),
      });
      host.toast('success', '模型源已添加', res.source.name); setForm(EMPTY_FORM); setFormTouched(false); setAddOpen(false); await loadSources();
    } catch (err) { host.toast('error', '添加模型源失败', errMsg(err)); }
  }));

  const handleDelete = () => (!deleting ? undefined : runExclusive(`del:${deleting.id}`, async () => {
    const target = deleting;
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/sources/${encodeURIComponent(target.id)}`, { method: 'DELETE' });
      host.toast('success', '已移除模型源', target.name); setDeleting(null);
      setAccessMap((prev) => { const next = { ...prev }; delete next[target.id]; return next; });
      await loadSources();
    } catch (err) { host.toast('error', '移除失败', errMsg(err)); }
  }));

  const handleCheck = (entry: ModelSourceEntry) => runExclusive(`chk:${entry.id}`, async () => {
    try {
      const res = await host.fetchJson<CheckAccessResponse>(`/api/plugins/${pluginId}/check-access`, { method: 'POST', body: JSON.stringify({ sourceId: entry.id, preferMirror: usingMirror }) });
      setAccessMap((prev) => ({ ...prev, [entry.id]: res })); host.toast(res.ok ? 'success' : 'warning', res.ok ? '源站可达' : '源站不可达', res.detail);
    } catch (err) {
      const detail = errMsg(err); setAccessMap((prev) => ({ ...prev, [entry.id]: { ok: false, detail } })); host.toast('error', '检测失败', detail);
    }
  });

  const handleDownload = (entry: ModelSourceEntry) => runExclusive(`dl:${entry.id}`, async () => {
    const sess = activeSessions.find((s) => s.id === selectedSessionId);
    if (!sess) { host.toast('warning', '暂无活跃云端会话'); return; }
    try {
      await host.fetchJson('/api/plugins/'+pluginId+'/sources/'+encodeURIComponent(entry.id)+'/enqueue',
        {method:'POST',body:JSON.stringify({providerId:sess.providerId,sessionId:sess.id,sessionName:sess.name,preferMirror:usingMirror,forceRefresh})});
      host.toast('success','已加入传输队列',entry.name);
      setTab('queue');
    } catch (err) { host.toast('error', '云端直下失败', errMsg(err)); }
  });

  const repoPlaceholder = form.sourceType === 'direct_url' ? 'https://example.com/model.safetensors' : form.sourceType === 'civitai' ? '版本 ID 或 https://civitai.com/...' : 'owner/repo';

  return (
    <div className="max-w-6xl mx-auto px-7 py-7 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-[22px] font-semibold tracking-tight">模型与存储</h1>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={status ? 'success' : 'neutral'}><ShieldCheck className="w-3 h-3" />{status ? (usingMirror ? 'HF 镜像源' : 'HF 官方源') : 'HF 配置加载中'}</Badge>
            <Badge tone={status ? 'success' : 'neutral'}><Globe className="w-3 h-3" />{status ? 'ModelScope 源' : 'ModelScope 配置加载中'}</Badge>
            <Badge tone={status?.civitaiTokenConfigured ? 'success' : 'neutral'}>{status ? (status.civitaiTokenConfigured ? 'Civitai 已配置凭证' : 'Civitai 公开模式') : 'Civitai 待检测'}</Badge>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" disabled={isBusy} onClick={() => { void loadSources(); setCacheRefreshSeq((n) => n + 1); }}><RefreshCw className="w-3.5 h-3.5" />刷新</Button>
          <Button variant="primary" disabled={isBusy} onClick={openAddModal}><Plus className="w-3.5 h-3.5" />添加模型源</Button>
        </div>
      </div>
      <Tabs value={tab} onChange={setTab} options={[{ value: 'sources', label: '模型源' }, {value:'queue',label:'传输队列'},{value:'cache',label:'缓存'},{value:'artifacts',label:'产物库'}]} />
      {tab==='queue'?<TransferTab host={host} pluginId={pluginId} refreshSeq={cacheRefreshSeq} sessions={activeSessions}/>:
        tab==='artifacts'?<ArtifactsTab host={host} pluginId={pluginId} refreshSeq={cacheRefreshSeq}/>:
        tab === 'cache' ? <CacheTab host={host} pluginId={pluginId} refreshSeq={cacheRefreshSeq} disabled={isBusy} forceRefresh={forceRefresh} onForceRefresh={setForceRefresh} /> : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
              <div className="relative flex-1" style={{ minWidth: 180, maxWidth: 280 }}>
                <Search className="w-3.5 h-3.5" style={{ position: 'absolute', left: 10, top: 11, color: 'var(--stelaxis-text-muted)', pointerEvents: 'none' }} />
                <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索名称、仓库或标签" style={{ paddingLeft: 32 }} />
              </div>
              <Select value={category} onChange={(e) => setCategory(e.target.value)} style={{ width: 136, flexShrink: 0 }}><option value="all">全部分类</option>{renderOptions(CATEGORY_LABELS)}</Select>
              {activeSessions.length > 0 ? <Select value={selectedSessionId} onChange={(e) => setSelectedSessionId(e.target.value)} style={{ width: 'auto', minWidth: 190, maxWidth: 240, flexShrink: 0 }} aria-label="目标云端会话"><option value="">选择活跃会话</option>{activeSessions.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.hardware})</option>)}</Select> : null}
            </div>
            <div className="flex items-center gap-3 flex-shrink-0">
              <Switch checked={forceRefresh} onChange={setForceRefresh} label="跳过缓存，重新下载" />
              <Switch checked={usingMirror} disabled={isBusy || !status} onChange={handleToggleMirror} label="HF 国内镜像" />
              {status ? <span className="text-xs tabular-nums" style={{ color: 'var(--stelaxis-text-secondary)' }}>并发 {status.downloadConcurrency}</span> : null}
            </div>
          </div>
          {loadError ? <ErrorState description="暂时无法读取模型来源。" onRetry={() => void loadSources()} /> : !status ? <Skeleton label="正在加载模型来源" /> : null}
          {!status || loadError ? null : filteredSources.length === 0 ? (
            <Card elevated><EmptyState title={sources.length === 0 ? '暂无收藏的模型源' : '没有匹配的模型源'} action={<Button variant="primary" onClick={openAddModal}><Plus className="w-3.5 h-3.5" />添加模型源</Button>} /></Card>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {filteredSources.map((entry) => {
                const check = accessMap[entry.id];
                return (
                  <Card key={entry.id} elevated><CardContent className="space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2 min-w-0"><HardDrive className="w-3.5 h-3.5 flex-shrink-0" style={{ color: 'var(--stelaxis-text-muted)' }} /><span className="text-sm font-semibold [overflow-wrap:anywhere]">{entry.name}</span></div>
                        <div className="text-xs font-mono [overflow-wrap:anywhere]" title={entry.repoOrUrl} style={{ color: 'var(--stelaxis-text-secondary)' }}>{entry.repoOrUrl}{entry.filename ? ` · ${entry.filename}` : ''}</div>
                      </div>
                      <Button variant="ghost" size="sm" disabled={isBusy} aria-label={`删除 ${entry.name}`} onClick={() => setDeleting(entry)}><Trash2 className="w-3.5 h-3.5" /></Button>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone="accent">{CATEGORY_LABELS[entry.category]}</Badge><Badge tone="neutral">{SOURCE_LABELS[entry.sourceType]}</Badge><Badge tone="neutral">{entry.revision}</Badge>
                      {entry.approxBytes!==undefined?<Badge tone="neutral">{fmtBytes(entry.approxBytes)}</Badge>:null}
                      {entry.precision?<Badge tone="neutral">{entry.precision}</Badge>:null}
                      {entry.role==='repo'||(['huggingface','modelscope'].includes(entry.sourceType)&&!entry.filename)?<Badge tone="danger">整仓模式{entry.fileCount?` · ${entry.fileCount} 个文件`:''}</Badge>:null}
                      {entry.requiresAuth?<Badge tone="neutral">受限仓库仅使用官方源</Badge>:null}
                      <Badge tone={entry.place&&entry.place!=='仅云端链接'?'success':'neutral'}>{entry.place??'仅云端链接'}</Badge>
                      {entry.tags.map((tag) => <Badge key={tag} tone="neutral">{tag}</Badge>)}
                    </div>
                    {check ? <div className="flex items-center gap-1.5 text-xs" style={{ color: check.ok ? 'var(--stelaxis-green)' : 'var(--stelaxis-red)' }}>{check.ok ? <CheckCircle2 className="w-3.5 h-3.5 flex-shrink-0" /> : <XCircle className="w-3.5 h-3.5 flex-shrink-0" />}<span className="min-w-0 tabular-nums [overflow-wrap:anywhere]" title={check.detail}>{check.statusCode ? `[${check.statusCode}] ` : ''}{check.detail}</span></div> : null}
                    <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                      <SourceFavoriteActions host={host} entry={entry} targets={{ ...favoriteTargets, trainer: favoriteTargets.trainer && status?.trainFavoritesAvailable === true }} />
                      <Button variant="secondary" size="sm" disabled={isBusy} onClick={() => void handleCheck(entry)}>{busyKey === `chk:${entry.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Globe className="w-3.5 h-3.5" />}检测可达性</Button>
                      <Button variant="primary" size="sm" disabled={isBusy || !canDownload} title={canDownload ? '加入传输队列' : '请选择一个可用的云端会话'} onClick={() => void handleDownload(entry)}>{busyKey === `dl:${entry.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}下载到会话</Button>
                    </div>
                  </CardContent></Card>
                );
              })}
            </div>
          )}
        </div>
      )}
      <Modal open={addOpen} title="添加模型源" closeDisabled={busyKey === 'create'} onClose={guard.requestClose}>
        {guard.prompt}
        {addOpen?<CatalogBrowser host={host} pluginId={pluginId} onChoose={patchForm}/>:null}
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3"><Field label="模型名称"><Input value={form.name} onChange={(e) => patchForm({ name: e.target.value })} placeholder="例如 MOSS Image Base" /></Field><Field label="自定义 ID（选填）"><Input value={form.id} onChange={(e) => patchForm({ id: e.target.value })} placeholder="moss-image-base" className="font-mono" /></Field></div>
          <div className="grid grid-cols-3 gap-3"><Field label="分类"><Select value={form.category} onChange={(e) => patchForm({ category: e.target.value as ModelSourceCategory })}>{renderOptions(CATEGORY_LABELS)}</Select></Field><Field label="资产角色"><Select value={form.role} onChange={(e) => patchForm({ role: e.target.value as ModelAssetRole })}>{renderOptions(ROLE_LABELS)}</Select></Field><Field label="源站"><Select value={form.sourceType} onChange={(e) => patchForm({ sourceType: e.target.value as CloudSourceType })}>{renderOptions(SOURCE_LABELS)}</Select></Field></div>
          <Field label="仓库 ID 或下载链接"><Input value={form.repoOrUrl} onChange={(e) => patchForm({ repoOrUrl: e.target.value })} placeholder={repoPlaceholder} className="font-mono" /></Field>
          <div className="grid grid-cols-2 gap-3"><Field label="分支 / 版本"><Input value={form.revision} onChange={(e) => patchForm({ revision: e.target.value })} placeholder="main" className="font-mono" /></Field><Field label="单文件筛选（选填）"><Input value={form.filename} onChange={(e) => patchForm({ filename: e.target.value })} placeholder="model.safetensors" className="font-mono" /></Field></div>
          <div className="grid grid-cols-2 gap-3"><Field label="SHA-256（选填）"><Input value={form.sha256} onChange={(e) => patchForm({ sha256: e.target.value })} placeholder="64 位十六进制" className="font-mono" /></Field><Field label="标签（逗号分隔）"><Input value={form.tags} onChange={(e) => patchForm({ tags: e.target.value })} placeholder="moss, bf16" /></Field></div>
          <Field label="预计字节数（选填）"><Input inputMode="numeric" value={form.approxBytes} onChange={e=>patchForm({approxBytes:e.target.value})}/></Field>
          {form.precision?<p className="text-xs">所选来源精度 {form.precision}</p>:null}
          {(form.role==='repo'||(['huggingface','modelscope'].includes(form.sourceType)&&Boolean(form.repoOrUrl.trim())&&!form.filename.trim()&&!/\/(?:resolve|blob)\//i.test(form.repoOrUrl)&&!/FilePath=/i.test(form.repoOrUrl)))?
            <div className="flex flex-wrap items-center gap-1.5 text-xs"><Badge tone="danger">整仓模式</Badge><span>将下载所选版本全部文件{form.fileCount?` · ${form.fileCount} 个文件`:''}{form.approxBytes?` · ${fmtBytes(Number(form.approxBytes))}`:''}</span></div>:null}
          <Switch checked={form.requiresAuth} onChange={(requiresAuth) => patchForm({ requiresAuth })} label="需要源站凭据" />
          {form.requiresAuth&&form.sourceType==='huggingface'?<p className="text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>受限仓库仅使用官方源，不通过镜像站转发凭据。</p>:null}
          {formTouched && formError ? <div className="text-xs" style={{ color: 'var(--stelaxis-red)' }}>{formError}</div> : null}
          <div className="flex justify-end gap-2 pt-2"><Button variant="secondary" disabled={busyKey === 'create'} onClick={guard.requestClose}>取消</Button><Button variant="primary" disabled={Boolean(formError) || isBusy} onClick={() => void handleCreate()}>{busyKey === 'create' ? '保存中...' : '保存'}</Button></div>
        </div>
      </Modal>
      <Modal dangerous open={deleting !== null} title="移除模型来源" closeDisabled={isBusy} onClose={() => { if (!busyRef.current) setDeleting(null); }}>
        {deleting ? <div className="space-y-4"><p className="text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>确认移除收藏「{deleting.name}」？此操作不会删除云端已有文件。</p><div className="flex justify-end gap-2"><Button type="button" data-stelaxis-cancel variant="secondary" disabled={isBusy} onClick={() => { if (!busyRef.current) setDeleting(null); }}>取消</Button><Button type="button" data-stelaxis-confirm variant="danger" disabled={isBusy} onClick={() => void handleDelete()}>确认移除</Button></div></div> : null}
      </Modal>
    </div>
  );
};

export default { Page };
