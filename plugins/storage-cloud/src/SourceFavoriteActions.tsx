import React, { useEffect, useState } from 'react';
import type { PluginClientHost, PluginDescriptor } from '@stelaxis/plugin-sdk';
import { Button } from '@stelaxis/ui';
import type { ListedModelSource, ModelSourceEntry } from './types.js';

const TRAINER_PLUGIN = 'stelaxis.trainer-studio';
const COMFY_PLUGIN = 'stelaxis.workload-comfyui';
const PRIMARY_ROLES: ReadonlySet<ModelSourceEntry['role']> = new Set(['transformer', 'unet', 'repo', 'lora_base']);
const COMFY_ROLES: Partial<Record<ModelSourceEntry['category'], readonly ModelSourceEntry['role'][]>> = {
  base_model: ['transformer', 'unet', 'repo'], lora: ['lora_base'], vae: ['vae'],
  text_encoder: ['text_encoder', 'text_encoder_2'], controlnet: ['auxiliary'],
};
const WEIGHT_FILE = /\.(?:safetensors|ckpt|pt|pth|bin|gguf)$/i;

function hasComfyWeight(entry: ModelSourceEntry): boolean {
  if (entry.filename) return WEIGHT_FILE.test(entry.filename);
  if (entry.sourceType !== 'direct_url') return false;
  try { return WEIGHT_FILE.test(new URL(entry.repoOrUrl).pathname); } catch { return false; }
}

export function useFavoriteTargets(host: PluginClientHost): { trainer: boolean; comfy: boolean } {
  const [plugins, setPlugins] = useState<PluginDescriptor[]>([]);
  useEffect(() => {
    let current = true;
    let updated = false;
    const ctrl = new AbortController();
    const disconnect = host.subscribe((event) => {
      if (event.type !== 'plugin.changed') return;
      updated = true;
      setPlugins(event.plugins);
    });
    if (!host.isPluginActive) {
      void host.fetchJson<{ plugins: PluginDescriptor[] }>('/api/core/plugins', { signal: ctrl.signal })
        .then((res) => { if (current && !updated) setPlugins(res.plugins); }, () => {});
    }
    return () => { current = false; ctrl.abort(); disconnect(); };
  }, [host]);
  const available = (id: string) => host.isPluginActive?.(id)
    ?? plugins.some((item) => item.manifest.id === id && item.enabled && item.status === 'active');
  return { trainer: available(TRAINER_PLUGIN), comfy: available(COMFY_PLUGIN) };
}

export function SourceFavoriteActions(props: {
  host: PluginClientHost;
  entry: ListedModelSource;
  targets: ReturnType<typeof useFavoriteTargets>;
}) {
  const { host, entry, targets } = props;
  if (!entry.identity) return null;
  const query = new URLSearchParams({ storageFavorite: entry.id, storageFavoriteIdentity: entry.identity });
  const open = (target: string) => host.navigate(`/p/${target}?${query}`);
  const canTrain = targets.trainer && entry.category === 'base_model' && PRIMARY_ROLES.has(entry.role);
  const canComfy = targets.comfy && COMFY_ROLES[entry.category]?.includes(entry.role) && hasComfyWeight(entry);
  return <>
    {canTrain ? <Button variant="secondary" size="sm" onClick={() => open(TRAINER_PLUGIN)}>用于训练</Button> : null}
    {canComfy ? <Button variant="secondary" size="sm" onClick={() => open(COMFY_PLUGIN)}>用于 ComfyUI</Button> : null}
  </>;
}
