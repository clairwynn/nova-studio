import { useEffect, useState } from 'react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';

export interface FavoriteSummary {
  id: string;
  identity: string;
  name: string;
  revision: string;
  filename?: string;
  role: string;
}
export type FavoriteSource = { loading: true } | { favorite: FavoriteSummary } | { error: string };

export function useFavoriteSource(host: PluginClientHost, pluginId: string, storageFavorite: string | undefined, expectedIdentity: string | undefined, engineId: string, profileId: string, hasStorage: boolean): FavoriteSource | null {
  const key = JSON.stringify([storageFavorite, expectedIdentity, engineId, profileId, hasStorage]);
  const [result, setResult] = useState<{ key: string; source: FavoriteSource }>();
  useEffect(() => {
    if (!storageFavorite || !engineId || !profileId || !hasStorage) { setResult(undefined); return; }
    const controller = new AbortController();
    host.fetchJson<{ ok: boolean; error?: string; favorite?: FavoriteSummary }>(
      `/api/plugins/${pluginId}/storage-favorite`,
      { method: 'POST', signal: controller.signal, body: JSON.stringify({ storageFavorite, ...(expectedIdentity ? { storageFavoriteIdentity: expectedIdentity } : {}), engineId, profileId }) },
    ).then((response) => {
      if (controller.signal.aborted) return;
      const source = response.ok && response.favorite?.id === storageFavorite && /^[0-9a-f]{64}$/.test(response.favorite.identity)
        && (!expectedIdentity || response.favorite.identity === expectedIdentity)
        ? { favorite: response.favorite }
        : { error: response.error || '当前收藏无法作为此画像的模型来源' };
      setResult({ key, source });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ key, source: { error: '无法核验模型收藏' } });
    });
    return () => { controller.abort(); };
  }, [engineId, expectedIdentity, hasStorage, host, key, pluginId, profileId, storageFavorite]);
  if (!storageFavorite) return null;
  if (!hasStorage) return { error: '当前未启用云存储插件，无法使用此模型收藏' };
  if (!engineId || !profileId) return { error: '选择模型画像后核验模型收藏' };
  return result?.key === key ? result.source : { loading: true };
}
