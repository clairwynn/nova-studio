import { useEffect, useMemo, useRef, useState } from 'react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import { parseDeliverySelection, type ComfyLinkedSelection, type ComfySelectionPreview } from '../comfySelectionTypes.js';

const FAVORITE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FAVORITE_IDENTITY = /^[a-f0-9]{64}$/;
const LINK_KEYS = ['deliveryRunId', 'deliveryIndex', 'storageFavorite', 'storageFavoriteIdentity'];

export function isComfyPluginAvailable(host: PluginClientHost, pluginId: string): boolean {
  return host.isPluginActive?.(pluginId) !== false;
}

export function canUseComfyLinks(host: PluginClientHost, links: ComfyLinkedSelection): boolean {
  return (!links.deliverySelection || isComfyPluginAvailable(host, 'stelaxis.trainer-studio'))
    && (!links.storageFavorite || isComfyPluginAvailable(host, 'stelaxis.storage-cloud'));
}

export function readComfySelection(search: string): ComfyLinkedSelection | null {
  const query = new URLSearchParams(search);
  if (LINK_KEYS.some((key) => query.getAll(key).length > 1)) return null;
  const runId = query.get('deliveryRunId');
  const index = query.get('deliveryIndex');
  const favorite = query.get('storageFavorite');
  const identity = query.get('storageFavoriteIdentity');
  if (favorite !== null && !FAVORITE_ID.test(favorite)) return null;
  if (identity !== null && (!favorite || !FAVORITE_IDENTITY.test(identity))) return null;
  if (index !== null && !/^(0|[1-9][0-9]{0,3})$/.test(index)) return null;
  const deliverySelection = runId !== null || index !== null
    ? parseDeliverySelection({ runId, ...(index === null ? {} : { index: Number(index) }) })
    : undefined;
  if (deliverySelection === null) return null;
  return {
    ...(deliverySelection ? { deliverySelection } : {}),
    ...(favorite ? { storageFavorite: favorite } : {}),
    ...(identity ? { storageFavoriteIdentity: identity } : {}),
  };
}

export function useComfyLinkedSelection(host: PluginClientHost, pluginId: string, search: string) {
  const [verified, setVerified] = useState<{ visit: object; preview: ComfySelectionPreview }>();
  const visit = useMemo(() => ({ selection: readComfySelection(search) }), [search]);
  const pinned = useRef<{ visit: object; identity: string } | undefined>(undefined);
  const { selection } = visit;
  const present = !selection || Boolean(selection.deliverySelection || selection.storageFavorite);
  const active = isComfyPluginAvailable(host, pluginId) && Boolean(selection && canUseComfyLinks(host, selection));

  useEffect(() => {
    if (!present || !selection || !active) return;
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const previewSelection = async () => {
      if (!isComfyPluginAvailable(host, pluginId) || !canUseComfyLinks(host, selection)) return;
      const current = new AbortController();
      controller = current;
      const identity = selection.storageFavoriteIdentity ?? (pinned.current?.visit === visit ? pinned.current.identity : undefined);
      const requested = identity ? { ...selection, storageFavoriteIdentity: identity } : selection;
      try {
        const preview = await host.fetchJson<ComfySelectionPreview>(`/api/plugins/${pluginId}/launch-selection`, {
          method: 'POST', body: JSON.stringify(requested), signal: current.signal,
        });
        if (current.signal.aborted) return;
        if (preview.ok && selection.storageFavorite) {
          const latestIdentity = preview.storage?.identity;
          if (!latestIdentity || !FAVORITE_IDENTITY.test(latestIdentity) || (identity && identity !== latestIdentity)) {
            setVerified({ visit, preview: { ok: false, error: '收藏内容已变化，请返回存储重新选择' } });
            return;
          }
          pinned.current = { visit, identity: latestIdentity };
        }
        setVerified({ visit, preview });
      } catch {
        if (!current.signal.aborted) setVerified({ visit, preview: { ok: false } });
      }
    };
    void previewSelection();
    const unsubscribe = host.subscribe((event) => {
      if (event.type !== 'plugin.changed' && !(selection.deliverySelection && event.type === 'train.artifact.delivered' && event.runId === selection.deliverySelection.runId)) return;
      controller?.abort();
      clearTimeout(timer);
      setVerified(undefined);
      // The host updates its active catalog in response to the same event.
      timer = setTimeout(() => void previewSelection(), 180);
    });
    return () => { unsubscribe(); controller?.abort(); clearTimeout(timer); };
  }, [host, pluginId, visit, selection, present, active]);

  const preview = !active || !selection ? { ok: false, error: selection ? '关联插件当前未启用' : '关联模型标识无效' }
    : verified?.visit === visit ? verified.preview : undefined;
  return {
    present, preview, blocked: present && !preview?.ok,
    links: present && preview?.ok && selection
      ? { ...selection, ...(preview.storage ? { storageFavoriteIdentity: preview.storage.identity } : {}) }
      : undefined,
    clear: () => {
      const query = new URLSearchParams(search);
      for (const key of LINK_KEYS) query.delete(key);
      const rest = query.toString();
      host.navigate(`/p/${pluginId}${rest ? '?' + rest : ''}`);
    },
  };
}
