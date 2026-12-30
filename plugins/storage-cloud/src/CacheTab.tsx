import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Clock, Database, HardDrive, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import {CacheControls} from './CacheControls.js';
import { Badge, Button, Card, CardContent, EmptyState, Modal } from '@stelaxis/ui';
import type { CacheEntryItem, CacheStatusResponse, CloudSourceType, EvictCacheResponse } from './types.js';

const SOURCE_LABELS: Record<CloudSourceType, string> = {
  huggingface: 'HuggingFace',
  modelscope: 'ModelScope',
  civitai: 'Civitai',
  direct_url: '直链',
};

export function fmtBytes(b: number): string {
  if (!Number.isFinite(b) || b <= 0) return '0 B';
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} GB`;
  if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${Math.round(b)} B`;
}

function fmtTime(ts?: number | null): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export interface CacheTabProps {
  host: PluginClientHost;
  pluginId: string;
  refreshSeq: number;
  disabled?: boolean;
  forceRefresh?:boolean;onForceRefresh?:(value:boolean)=>void;
}

export const CacheTab: React.FC<CacheTabProps> = ({ host, pluginId, refreshSeq, disabled,forceRefresh,onForceRefresh }) => {
  const [cache, setCache] = useState<CacheStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<CacheEntryItem | null>(null);
  const [evictingKey, setEvictingKey] = useState<string | null>(null);
  const evictLockRef=useRef(false);
  const request=useRef<AbortController|null>(null);
  const reqSeq=useRef(0);

  const loadCache = useCallback(async (refresh=false) => {
    const seq=++reqSeq.current;
    request.current?.abort();
    const controller=new AbortController();
    request.current=controller;
    setLoading(true);
    try {
      const res = await host.fetchJson<CacheStatusResponse>(`/api/plugins/${pluginId}/cache?live=1${refresh?'&refresh=1':''}`,{signal:controller.signal});
      if(controller.signal.aborted||seq!==reqSeq.current)return;
      setCache(res);
      setLoadError(null);
    } catch (err) {
      if(!controller.signal.aborted&&seq===reqSeq.current)setLoadError(errMsg(err));
    } finally {
      if(!controller.signal.aborted&&seq===reqSeq.current)setLoading(false);
    }
  }, [host, pluginId]);

  useEffect(() => {
    void loadCache();
    return ()=>{reqSeq.current+=1;request.current?.abort();};
  }, [loadCache, refreshSeq]);

  const handleEvict = async () => {
    if (!confirmTarget || evictLockRef.current) return;
    evictLockRef.current = true;
    const target = confirmTarget;
    setEvictingKey(target.key);
    try {
      await host.fetchJson<EvictCacheResponse>(
        `/api/plugins/${pluginId}/cache/${encodeURIComponent(target.key)}`,
        { method: 'DELETE' },
      );
      host.toast('success', '已清理模型缓存', `${target.name || target.repoOrUrl} · 释放 ${fmtBytes(target.sizeBytes)}`);
      setConfirmTarget(null);
      await loadCache();
    } catch (err) {
      host.toast('error', '清理缓存失败', errMsg(err));
    } finally {
      evictLockRef.current = false;
      setEvictingKey(null);
    }
  };

  const entries=[...(cache?.entries??[]),...(cache?.staleEntries??[])];
  const isBusy = Boolean(disabled || loading || evictingKey !== null);

  return (
    <div className="space-y-4" data-testid="cache-tab-panel">
      {cache&&<CacheControls host={host} pluginId={pluginId} cache={cache} refresh={loadCache} forceRefresh={forceRefresh} onForceRefresh={onForceRefresh}/>}
      <Card elevated>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <Database className="w-4 h-4 flex-shrink-0" style={{ color: 'var(--stelaxis-accent)' }} />
              <span className="text-[14px] font-semibold tabular-nums" data-testid="cache-total-summary">
                总占用 {fmtBytes(cache?.totalBytes ?? 0)} · {cache?.entryCount ?? 0} 项
              </span>
              <Badge tone={cache?.enabled ? 'success' : 'neutral'}>
                {cache?.enabled ? '缓存已启用' : '缓存未启用'}
              </Badge>
              {cache?.mode==='remote_drive'&&<>
                <Badge tone={cache.mounted?'success':'warning'}>{cache.mounted?'云盘已挂载':'云盘未挂载'}</Badge>
                <Badge>{cache.writeBack?'已开启写回':'写回已关闭'}</Badge>
              </>}
              {(cache?.invalidCount ?? 0) > 0 ? (
                <Badge tone="warning">已隔离 {cache?.invalidCount} 条损坏项</Badge>
              ) : null}
            </div>
            <Button
              variant="secondary"
              size="sm"
              disabled={isBusy}
              onClick={() => void loadCache(true)}
              data-testid="cache-refresh-btn"
            >
              {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              刷新
            </Button>
          </div>
          {cache?.mode==='remote_drive'&&cache.sessions?.length?<ul aria-label="云盘会话状态" className="text-xs space-y-1">
            {cache.sessions.map(s=><li key={s.id}>{s.name} · {{ready:'已挂载',drive_unmounted:'未挂载',
              directory_missing:'已挂载，缓存目录未就绪',unavailable:'暂时无法核实'}[s.state]}</li>)}
          </ul>:null}

          {cache ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 text-xs"
              style={{ color: 'var(--stelaxis-text-secondary)' }}
            >
              <span className="font-mono truncate" title={cache.cacheDir}>
                目录：{cache.cacheDir}
              </span>
              <span className="inline-flex items-center gap-1 tabular-nums flex-shrink-0">
                <Clock className="w-3 h-3" />
                最近命中：{cache.lastHitAt ? fmtTime(cache.lastHitAt) : '暂无命中'}
              </span>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {cache?.warning?<p role="status" className="text-xs text-[var(--stelaxis-text-secondary)]">{cache.warning}</p>:null}
      {loadError ? (
        <Card elevated>
          <CardContent className="flex items-center justify-between gap-3">
            <span className="text-xs" style={{ color: 'var(--stelaxis-red)' }}>
              缓存读取失败 · {loadError}
            </span>
            <Button variant="secondary" size="sm" disabled={isBusy} onClick={() => void loadCache()}>
              重试
            </Button>
          </CardContent>
        </Card>
      ) : null}

      {!cache && loading ? (
        <Card elevated>
          <CardContent className="flex items-center justify-center gap-2 py-10 text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>
            <Loader2 className="w-4 h-4 animate-spin" />
            正在读取缓存索引...
          </CardContent>
        </Card>
      ) : null}

      {cache && entries.length === 0 ? (
        <Card elevated>
          <EmptyState
            title="暂无已缓存模型"
            description={cache.mode==='ephemeral'?'这里只显示活跃会话的临时缓存。':
              cache.mode==='local'?'文件校验完成后会存入所选本机目录。':'请选择已挂载云盘的会话，按需开启写回。'}
          />
        </Card>
      ) : null}

      {cache && entries.length > 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {entries.map((entry) => {
            const isRemoving = evictingKey === entry.key;
            return (
              <Card key={entry.key} elevated data-testid={`cache-card-${entry.key.slice(0, 12)}`}>
                <CardContent className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2 min-w-0">
                        <HardDrive className="w-3.5 h-3.5 flex-shrink-0" style={{ color: 'var(--stelaxis-text-muted)' }} />
                        <span className="text-[14px] font-semibold truncate" title={entry.name || entry.repoOrUrl}>
                          {entry.name || entry.repoOrUrl}
                        </span>
                      </div>
                      <div
                        className="text-xs font-mono truncate"
                        title={entry.repoOrUrl}
                        style={{ color: 'var(--stelaxis-text-secondary)' }}
                      >
                        {entry.repoOrUrl}
                        {entry.filename ? ` · ${entry.filename}` : ''}
                      </div>
                    </div>
                    <Badge tone="accent" className="tabular-nums flex-shrink-0">
                      {fmtBytes(entry.sizeBytes)}
                    </Badge>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {cache.staleEntries?.some(e=>e.key===entry.key)?<Badge tone="warning">旧缓存目录</Badge>:null}
                    <Badge tone="neutral">{SOURCE_LABELS[entry.sourceType] ?? entry.sourceType}</Badge>
                    <Badge tone={entry.valid?'success':'danger'}>{entry.valid?'有效':'损坏'}</Badge>
                    <Badge tone="neutral">{entry.mode === 'repo' ? '完整仓库' : '单文件'}</Badge>
                    <Badge tone="neutral">{entry.revision || 'main'}</Badge>
                    {entry.fileCount > 1 ? <Badge tone="neutral">{entry.fileCount} 个文件</Badge> : null}
                  </div>

                  <div
                    className="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums"
                    style={{ color: 'var(--stelaxis-text-secondary)' }}
                  >
                    <span className="inline-flex items-center gap-1">
                      <Clock className="w-3 h-3 flex-shrink-0" />
                      最近命中：{entry.lastHitAt ? fmtTime(entry.lastHitAt) : '尚未命中'}
                    </span>
                    <span style={{ color: 'var(--stelaxis-text-muted)' }}>
                      更新：{fmtTime(entry.updatedAt)}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-1">
                    <span className="text-[11px] font-mono truncate" title={entry.key} style={{ color: 'var(--stelaxis-text-muted)' }}>
                      #{entry.key.slice(0, 12)}
                    </span>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={isBusy}
                      data-testid={`cache-evict-${entry.key.slice(0, 12)}`}
                      onClick={() => setConfirmTarget(entry)}
                    >
                      {isRemoving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                      清理缓存
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      ) : null}

      <Modal dangerous
        open={confirmTarget !== null}
        title="清理模型缓存"
        closeDisabled={evictingKey !== null}
        onClose={() => { if (!evictLockRef.current) setConfirmTarget(null); }}
      >
        {confirmTarget ? (
          <div className="space-y-4">
            <p className="text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>
              确认清理缓存中的「{confirmTarget.name || confirmTarget.repoOrUrl}」（{fmtBytes(confirmTarget.sizeBytes)}）？清理后下次下载将重新回源拉取。
            </p>
            <div className="flex justify-end gap-2">
              <Button type="button" data-stelaxis-cancel variant="secondary" disabled={evictingKey !== null} onClick={() => { if (!evictLockRef.current) setConfirmTarget(null); }}>
                取消
              </Button>
              <Button
                variant="danger"
                disabled={evictingKey !== null}
                type="button" data-stelaxis-confirm data-testid="cache-evict-confirm"
                onClick={() => void handleEvict()}
              >
                {evictingKey ? '清理中...' : '确认清理'}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
};
