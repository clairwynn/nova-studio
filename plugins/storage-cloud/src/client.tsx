import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Download, Globe, HardDrive, Loader2, Plus, RefreshCw, Search, ShieldCheck, Trash2, XCircle, Zap } from 'lucide-react';
import type { CloudDownloadProgress, ModelAssetRole, PluginClientHost } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, EmptyState, Input, Modal, ProgressBar, Select, Switch, Tabs } from '@nova/ui';
import { CacheTab, fmtBytes } from './CacheTab.js';
import type { CheckAccessResponse, CloudSourceType, CreateSourceResponse, DownloadToSessionResponse, ListSourcesResponse, ModelSourceCategory, ModelSourceEntry, SourceProviderStatus } from './types.js';

const DEFAULT_HF_ENDPOINT = 'https://huggingface.co';
const HF_MIRROR_ENDPOINT = 'https://hf-mirror.com';
const SHELL_RE = /[;|&$`><\n\r'"\u0000-\u001f\u007f]/;
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const REV_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const SAFE_SEG_RE = /^[A-Za-z0-9._@+-]+$/;
const SHA_RE = /^[0-9a-f]{64}$/i;
const BLOCKED_HOSTS = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback', 'metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data']);
const CATEGORY_LABELS: Record<ModelSourceCategory, string> = { base_model: '底模', vae: 'VAE', lora: 'LoRA', text_encoder: '文本编码器', controlnet: 'ControlNet', other: '其他' };
const SOURCE_LABELS: Record<CloudSourceType, string> = { huggingface: 'HuggingFace', modelscope: 'ModelScope', civitai: 'Civitai', direct_url: '直链' };
const ROLE_LABELS: Record<ModelAssetRole, string> = { transformer: 'Transformer', unet: 'UNet', vae: 'VAE', text_encoder: 'Text Encoder', text_encoder_2: 'Text Encoder 2', lora_base: 'LoRA', repo: '完整仓库', auxiliary: '辅助文件' };
const STAGE_LABELS: Record<CloudDownloadProgress['stage'], string> = { checking_cache: '检查缓存', downloading: '下载中', verifying: '校验中', linking: '链接中', done: '已完成', failed: '失败' };
const EMPTY_FORM = { id: '', name: '', category: 'base_model' as ModelSourceCategory, role: 'transformer' as ModelAssetRole, sourceType: 'huggingface' as CloudSourceType, repoOrUrl: '', revision: 'main', filename: '', sha256: '', tags: '' };
type DraftForm = typeof EMPTY_FORM;

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return null;
  const nums = parts.map(Number);
  return nums.some((n) => n < 0 || n > 255) ? null : [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}
function isBlockedV4(v4: readonly [number, number, number, number]): boolean {
  const [a, b] = v4;
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0));
}
function isPrivateHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h || BLOCKED_HOSTS.has(h) || /^(?:\d+|0x[0-9a-f]+)$/i.test(h) || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const v4 = parseIpv4(h);
  if (v4) return isBlockedV4(v4);
  if (!h.includes(':')) return false;
  let norm = h.split('%')[0] ?? '';
  const lc = norm.lastIndexOf(':'), tail = norm.slice(lc + 1);
  if (tail.includes('.')) { const tv = parseIpv4(tail); if (!tv) return true; norm = `${norm.slice(0, lc + 1)}${((tv[0] << 8) | tv[1]).toString(16)}:${((tv[2] << 8) | tv[3]).toString(16)}`; }
  const halves = norm.split('::');
  if (halves.length > 2) return true;
  const l = halves[0] ? halves[0].split(':') : [], r = halves[1] ? halves[1].split(':') : [], miss = halves.length === 2 ? 8 - l.length - r.length : 0;
  const all = miss < 0 || (halves.length === 1 && l.length !== 8) ? null : [...l, ...Array.from({ length: miss }, () => '0'), ...r];
  if (!all || all.some((s) => !/^[0-9a-f]{1,4}$/.test(s))) return true;
  const g = all.map((s) => Number.parseInt(s, 16)), g0 = g[0]!, g5 = g[5]!, g6 = g[6]!, g7 = g[7]!;
  if ((g.slice(0, 6).every((n) => n === 0) && g6 === 0 && g7 <= 1) || (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) return true;
  return g.slice(0, 5).every((n) => n === 0) && (g5 === 0xffff || g5 === 0) && isBlockedV4([(g6 >> 8) & 255, g6 & 255, (g7 >> 8) & 255, g7 & 255]);
}
function validateUrl(raw: string, allowed?: readonly string[], requireHttps?: boolean): string | null {
  try {
    const u = new URL(raw);
    if (requireHttps ? u.protocol !== 'https:' : (u.protocol !== 'http:' && u.protocol !== 'https:')) return requireHttps ? '仅支持 https 协议' : '仅支持 http/https 协议';
    if (u.username || u.password) return '禁止在链接中内嵌账号密码';
    if (isPrivateHost(u.hostname)) return '禁止访问内网、回环或元数据地址';
    const host = u.hostname.toLowerCase();
    if (allowed && !allowed.some((d) => host === d || host.endsWith(`.${d}`))) return `仅支持域名：${allowed.join(' / ')}`;
    const badPath = u.pathname.split('/').some((seg) => { if (!seg) return false; try { const d = decodeURIComponent(seg); return d.includes('..') || d.includes('/') || d.includes('\\') || d.includes('\0'); } catch { return true; } });
    return badPath ? '链接路径禁止包含穿越段' : null;
  } catch { return '请输入合法的 URL'; }
}
function validateDraft(form: DraftForm): string | null {
  const name = form.name.trim(), id = form.id.trim(), target = form.repoOrUrl.trim(), rev = form.revision.trim(), file = form.filename.trim(), sha = form.sha256.trim();
  if (!name) return '请填写模型名称';
  if (name.length > 80) return '模型名称不能超过 80 字符';
  if (id && !ID_RE.test(id)) return 'ID 仅允许小写字母、数字、点、下划线和连字符';
  if (!target) return '请填写仓库 ID 或下载链接';
  if (SHELL_RE.test(target) || /\s/.test(target)) return '源地址包含非法字符';
  if (form.sourceType === 'direct_url') {
    const err = validateUrl(target); if (err) return err;
  } else if (form.sourceType === 'civitai') {
    if (!/^(?:civitai:)?\d{1,12}$/i.test(target)) {
      const err = validateUrl(target, ['civitai.com'], true); if (err) return err;
      if (new URL(target).searchParams.has('token')) return '禁止在链接查询参数中携带明文 token';
    }
  } else if (REPO_RE.test(target)) {
    if (target.includes('..')) return '仓库 ID 禁止包含 ..';
  } else {
    const err = validateUrl(target, form.sourceType === 'huggingface' ? ['huggingface.co', 'hf-mirror.com'] : ['modelscope.cn']); if (err) return err;
    const segs = new URL(target).pathname.split('/').filter(Boolean);
    const repoSegs = form.sourceType === 'modelscope' && segs[0] === 'models' ? segs.slice(1) : segs;
    if (repoSegs.length < 2) return '仓库 URL 缺少 owner/repo 路径';
  }
  if (rev && (SHELL_RE.test(rev) || /\s/.test(rev) || !REV_RE.test(rev) || rev.includes('..') || rev.startsWith('-') || rev.startsWith('/') || rev.endsWith('/'))) return '分支或版本号包含非法字符';
  if (file && (SHELL_RE.test(file) || file.includes('\\') || file.startsWith('/') || /^[A-Za-z]:/.test(file) || file.split('/').some((s) => !s || s === '.' || s.includes('..') || !SAFE_SEG_RE.test(s)))) return '文件名必须为安全相对路径';
  return sha && !SHA_RE.test(sha) ? 'SHA-256 必须为 64 位十六进制字符' : null;
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const renderOptions = (map: Record<string, string>) => Object.entries(map).map(([k, v]) => <option key={k} value={k}>{v}</option>);
const Field: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => <div className="space-y-1"><label className="text-xs font-medium">{label}</label>{children}</div>;

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const [tab, setTab] = useState('sources');
  const [sources, setSources] = useState<ModelSourceEntry[]>([]);
  const [status, setStatus] = useState<SourceProviderStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [category, setCategory] = useState('all');
  const [query, setQuery] = useState('');
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [form, setForm] = useState<DraftForm>(EMPTY_FORM);
  const [formTouched, setFormTouched] = useState(false);
  const [deleting, setDeleting] = useState<ModelSourceEntry | null>(null);
  const [accessMap, setAccessMap] = useState<Record<string, CheckAccessResponse>>({});
  const [progressMap, setProgressMap] = useState<Record<string, CloudDownloadProgress>>({});
  const [cacheHitMap, setCacheHitMap] = useState<Record<string, number>>({});
  const [cacheRefreshSeq, setCacheRefreshSeq] = useState(0);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const busyRef = useRef(false);
  const patchForm = (patch: Partial<DraftForm>) => { setFormTouched(true); setForm((prev) => ({ ...prev, ...patch })); };
  const openAddModal = () => { setForm(EMPTY_FORM); setFormTouched(false); setAddOpen(true); };

  const loadSources = useCallback(async () => {
    try {
      const res = await host.fetchJson<ListSourcesResponse>(`/api/plugins/${pluginId}/sources`);
      setSources(res.sources); setStatus(res.status); setLoadError(null);
      setSelectedSessionId((prev) => (prev && res.status.activeSessions.some((s) => s.id === prev) ? prev : res.status.activeSessions[0]?.id ?? ''));
    } catch (err) { setLoadError(errMsg(err)); }
  }, [host, pluginId]);

  useEffect(() => {
    void loadSources();
    return host.subscribe((ev) => {
      if (ev.type === 'storage.download.progress') {
        setProgressMap((prev) => ({ ...prev, [`${ev.progress.taskId}:${ev.progress.assetRole}`]: ev.progress }));
        if (ev.progress.stage === 'done' && ev.progress.cacheHit) setCacheRefreshSeq((n) => n + 1);
      } else if (ev.type === 'storage.cache.changed') setCacheRefreshSeq((n) => n + 1);
      else if (ev.type === 'plugin.changed' || ev.type === 'compute.changed' || (ev.type === 'settings.changed' && ev.scope === pluginId)) { void loadSources(); setCacheRefreshSeq((n) => n + 1); }
    });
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
  const progressList = useMemo(() => Object.values(progressMap).slice(-4), [progressMap]);
  const usingMirror = status?.usingMirror ?? false;
  const activeSessions = status?.activeSessions ?? [];
  const canDownload = Boolean(status?.computeAvailable && activeSessions.length > 0);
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
        method: 'POST', body: JSON.stringify({ id: form.id.trim() || undefined, name: form.name.trim(), category: form.category, role: form.role, sourceType: form.sourceType, repoOrUrl: form.repoOrUrl.trim(), revision: form.revision.trim() || undefined, filename: form.filename.trim() || undefined, sha256: form.sha256.trim() || undefined, tags }),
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
    const sess = activeSessions.find((s) => s.id === selectedSessionId) ?? activeSessions[0];
    if (!sess) { host.toast('warning', '暂无活跃云端会话'); return; }
    try {
      const res = await host.fetchJson<DownloadToSessionResponse>(`/api/plugins/${pluginId}/download-to-session`, { method: 'POST', body: JSON.stringify({ sourceIds: [entry.id], providerId: sess.providerId, sessionId: sess.id, sessionName: sess.name, preferMirror: usingMirror }) });
      if (res.ok && res.cacheHits > 0) { setCacheHitMap((prev) => ({ ...prev, [entry.id]: res.cacheHits })); setCacheRefreshSeq((n) => n + 1); }
      host.toast(res.ok ? 'success' : 'error', res.ok ? (res.cacheHits > 0 ? '云端直下完成（缓存命中）' : '云端直下完成') : '云端直下失败', res.ok ? (res.cacheHits > 0 ? `${entry.name} · 缓存命中 ${res.cacheHits} 项` : `${entry.name} · ${fmtBytes(res.downloadedBytes)}`) : res.error || '请检查会话与源站凭据');
    } catch (err) { host.toast('error', '云端直下失败', errMsg(err)); }
  });

  const repoPlaceholder = form.sourceType === 'direct_url' ? 'https://example.com/model.safetensors' : form.sourceType === 'civitai' ? '版本 ID 或 https://civitai.com/...' : 'owner/repo';

  return (
    <div className="max-w-6xl mx-auto px-7 py-7 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-[22px] font-semibold tracking-tight">模型与存储</h1>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={status ? 'success' : 'neutral'}><ShieldCheck className="w-3 h-3" />{status ? (usingMirror ? 'HF 就绪 · 镜像' : 'HF 就绪') : 'HF 待检测'}</Badge>
            <Badge tone={status ? 'success' : 'neutral'}><Globe className="w-3 h-3" />{status ? 'ModelScope 就绪' : 'ModelScope 待检测'}</Badge>
            <Badge tone={status?.civitaiTokenConfigured ? 'success' : 'warning'}>{status ? (status.civitaiTokenConfigured ? 'Civitai 已配置 Token' : 'Civitai 未配置 Token') : 'Civitai 待检测'}</Badge>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" disabled={isBusy} onClick={() => { void loadSources(); setCacheRefreshSeq((n) => n + 1); }}><RefreshCw className="w-3.5 h-3.5" />刷新</Button>
          <Button variant="primary" disabled={isBusy} onClick={openAddModal}><Plus className="w-3.5 h-3.5" />添加模型源</Button>
        </div>
      </div>
      <Tabs value={tab} onChange={setTab} options={[{ value: 'sources', label: '模型源' }, { value: 'cache', label: '云端缓存' }]} />
      {tab === 'cache' ? <CacheTab host={host} pluginId={pluginId} refreshSeq={cacheRefreshSeq} disabled={isBusy} /> : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
              <div className="relative flex-1" style={{ minWidth: 180, maxWidth: 280 }}>
                <Search className="w-3.5 h-3.5" style={{ position: 'absolute', left: 10, top: 11, color: 'var(--nova-text-muted)', pointerEvents: 'none' }} />
                <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索名称、仓库或标签" style={{ paddingLeft: 32 }} />
              </div>
              <Select value={category} onChange={(e) => setCategory(e.target.value)} style={{ width: 136, flexShrink: 0 }}><option value="all">全部分类</option>{renderOptions(CATEGORY_LABELS)}</Select>
              {activeSessions.length > 0 ? <Select value={selectedSessionId} onChange={(e) => setSelectedSessionId(e.target.value)} style={{ width: 'auto', minWidth: 190, maxWidth: 240, flexShrink: 0 }} aria-label="目标云端会话">{activeSessions.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.hardware})</option>)}</Select> : null}
            </div>
            <div className="flex items-center gap-3 flex-shrink-0">
              <Switch checked={usingMirror} disabled={isBusy || !status} onChange={handleToggleMirror} label="HF 国内镜像" />
              {status ? <span className="text-xs tabular-nums" style={{ color: 'var(--nova-text-secondary)' }}>并发 {status.downloadConcurrency}</span> : null}
            </div>
          </div>
          {loadError ? <Card elevated><CardContent className="flex items-center justify-between gap-3"><span className="text-xs" style={{ color: 'var(--nova-red)' }}>读取失败：{loadError}</span><Button variant="secondary" size="sm" onClick={() => void loadSources()}>重试</Button></CardContent></Card> : null}
          {progressList.length > 0 ? (
            <Card elevated><CardContent className="space-y-3">
              {progressList.map((p) => (
                <div key={`${p.taskId}:${p.assetRole}`} className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 min-w-0"><Badge tone={p.stage === 'failed' ? 'danger' : p.stage === 'done' ? 'success' : 'accent'}>{STAGE_LABELS[p.stage]}</Badge>{p.cacheHit ? <Badge tone="success"><Zap className="w-3 h-3" />缓存命中</Badge> : null}<span className="font-medium truncate">{p.sourceLabel}</span></div>
                    <span className="tabular-nums flex-shrink-0" style={{ color: 'var(--nova-text-secondary)' }}>{p.cacheHit ? `${fmtBytes(p.totalBytes)} · 零流量复用` : `${fmtBytes(p.downloadedBytes)}${p.totalBytes > 0 ? ` / ${fmtBytes(p.totalBytes)} (${Math.min(100, Math.round((p.downloadedBytes / p.totalBytes) * 100))}%)` : ''} · ${fmtBytes(p.speedBytesPerSec)}/s`}</span>
                  </div>
                  <ProgressBar value={p.cacheHit && p.stage === 'done' ? 100 : (p.totalBytes > 0 ? p.downloadedBytes : (p.stage === 'done' ? 100 : 15))} max={p.cacheHit && p.stage === 'done' ? 100 : (p.totalBytes > 0 ? p.totalBytes : 100)} />
                </div>
              ))}
            </CardContent></Card>
          ) : null}
          {filteredSources.length === 0 ? (
            <Card elevated><EmptyState title={sources.length === 0 ? '暂无收藏的模型源' : '没有匹配的模型源'} action={<Button variant="primary" onClick={openAddModal}><Plus className="w-3.5 h-3.5" />添加模型源</Button>} /></Card>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {filteredSources.map((entry) => {
                const check = accessMap[entry.id], hitCount = cacheHitMap[entry.id] ?? 0;
                return (
                  <Card key={entry.id} elevated><CardContent className="space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2 min-w-0"><HardDrive className="w-3.5 h-3.5 flex-shrink-0" style={{ color: 'var(--nova-text-muted)' }} /><span className="text-[14px] font-semibold truncate">{entry.name}</span></div>
                        <div className="text-xs font-mono truncate" title={entry.repoOrUrl} style={{ color: 'var(--nova-text-secondary)' }}>{entry.repoOrUrl}{entry.filename ? ` · ${entry.filename}` : ''}</div>
                      </div>
                      <Button variant="ghost" size="sm" disabled={isBusy} aria-label={`删除 ${entry.name}`} onClick={() => setDeleting(entry)}><Trash2 className="w-3.5 h-3.5" /></Button>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone="accent">{CATEGORY_LABELS[entry.category]}</Badge><Badge tone="neutral">{SOURCE_LABELS[entry.sourceType]}</Badge><Badge tone="neutral">{entry.revision}</Badge>
                      {hitCount > 0 ? <Badge tone="success"><Zap className="w-3 h-3" />缓存命中</Badge> : null}
                      {entry.tags.map((tag) => <Badge key={tag} tone="neutral">{tag}</Badge>)}
                    </div>
                    {check ? <div className="flex items-center gap-1.5 text-xs" style={{ color: check.ok ? 'var(--nova-green)' : 'var(--nova-red)' }}>{check.ok ? <CheckCircle2 className="w-3.5 h-3.5 flex-shrink-0" /> : <XCircle className="w-3.5 h-3.5 flex-shrink-0" />}<span className="truncate tabular-nums" title={check.detail}>{check.statusCode ? `[${check.statusCode}] ` : ''}{check.detail}</span></div> : null}
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <Button variant="secondary" size="sm" disabled={isBusy} onClick={() => void handleCheck(entry)}>{busyKey === `chk:${entry.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Globe className="w-3.5 h-3.5" />}检测可达性</Button>
                      <Button variant="primary" size="sm" disabled={isBusy || !canDownload} title={canDownload ? '触发云端直下' : '需启用算力池并保持活跃会话'} onClick={() => void handleDownload(entry)}>{busyKey === `dl:${entry.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}云端直下</Button>
                    </div>
                  </CardContent></Card>
                );
              })}
            </div>
          )}
        </div>
      )}
      <Modal open={addOpen} title="添加模型源" onClose={() => { if (busyKey !== 'create') setAddOpen(false); }}>
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3"><Field label="模型名称"><Input value={form.name} onChange={(e) => patchForm({ name: e.target.value })} placeholder="例如：FLUX.1-dev" /></Field><Field label="自定义 ID（选填）"><Input value={form.id} onChange={(e) => patchForm({ id: e.target.value })} placeholder="flux-dev" className="font-mono" /></Field></div>
          <div className="grid grid-cols-3 gap-3"><Field label="分类"><Select value={form.category} onChange={(e) => patchForm({ category: e.target.value as ModelSourceCategory })}>{renderOptions(CATEGORY_LABELS)}</Select></Field><Field label="资产角色"><Select value={form.role} onChange={(e) => patchForm({ role: e.target.value as ModelAssetRole })}>{renderOptions(ROLE_LABELS)}</Select></Field><Field label="源站"><Select value={form.sourceType} onChange={(e) => patchForm({ sourceType: e.target.value as CloudSourceType })}>{renderOptions(SOURCE_LABELS)}</Select></Field></div>
          <Field label="仓库 ID 或下载链接"><Input value={form.repoOrUrl} onChange={(e) => patchForm({ repoOrUrl: e.target.value })} placeholder={repoPlaceholder} className="font-mono" /></Field>
          <div className="grid grid-cols-2 gap-3"><Field label="分支 / 版本"><Input value={form.revision} onChange={(e) => patchForm({ revision: e.target.value })} placeholder="main" className="font-mono" /></Field><Field label="单文件筛选（选填）"><Input value={form.filename} onChange={(e) => patchForm({ filename: e.target.value })} placeholder="model.safetensors" className="font-mono" /></Field></div>
          <div className="grid grid-cols-2 gap-3"><Field label="SHA-256（选填）"><Input value={form.sha256} onChange={(e) => patchForm({ sha256: e.target.value })} placeholder="64 位十六进制" className="font-mono" /></Field><Field label="标签（逗号分隔）"><Input value={form.tags} onChange={(e) => patchForm({ tags: e.target.value })} placeholder="flux, bf16" /></Field></div>
          {formTouched && formError ? <div className="text-xs" style={{ color: 'var(--nova-red)' }}>{formError}</div> : null}
          <div className="flex justify-end gap-2 pt-2"><Button variant="secondary" disabled={busyKey === 'create'} onClick={() => setAddOpen(false)}>取消</Button><Button variant="primary" disabled={Boolean(formError) || isBusy} onClick={() => void handleCreate()}>{busyKey === 'create' ? '保存中...' : '保存'}</Button></div>
        </div>
      </Modal>
      <Modal open={deleting !== null} title="确认移除模型源？" onClose={() => { if (!busyKey?.startsWith('del:')) setDeleting(null); }}>
        {deleting ? <div className="space-y-4"><p className="text-xs" style={{ color: 'var(--nova-text-secondary)' }}>确认移除收藏「{deleting.name}」？此操作不会删除云端已有文件。</p><div className="flex justify-end gap-2"><Button variant="secondary" disabled={isBusy} onClick={() => setDeleting(null)}>取消</Button><Button variant="danger" disabled={isBusy} onClick={() => void handleDelete()}>确认移除</Button></div></div> : null}
      </Modal>
    </div>
  );
};

export default { Page };
