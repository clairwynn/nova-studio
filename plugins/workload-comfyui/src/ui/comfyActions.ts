import type { GpuTier, PluginClientHost, RunRecord } from '@stelaxis/plugin-sdk';
import type { DeliverySelection } from '../comfySelectionTypes.js';
import {
  makeIdempotencyKey,
  type ComfyCustomNodeSpec,
  type ComfyLaunchPayload,
  type ComfyPreset,
  type RestartComfyResponse,
  type StopComfyResponse,
} from './comfyTypes.js';

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;

export function normalizeOptionalRunId(runId: unknown): string | undefined {
  if (typeof runId !== 'string') return undefined;
  const trimmed = runId.trim();
  if (!trimmed || trimmed !== runId || CONTROL_CHAR_RE.test(trimmed)) return undefined;
  return trimmed;
}

export async function startComfyRun(host: PluginClientHost, pluginId: string, payload: ComfyLaunchPayload): Promise<RunRecord> {
  const idempotencyKey = payload.idempotencyKey?.trim() || makeIdempotencyKey();
  const res = await host.fetchJson<{ run: RunRecord }>(`/api/plugins/${pluginId}/start`, {
    method: 'POST',
    body: JSON.stringify({ ...payload, idempotencyKey }),
  });
  return res.run;
}

export async function fetchLatestComfyRun(host: PluginClientHost, pluginId: string): Promise<RunRecord | null> {
  const res = await host.fetchJson<{ runs: RunRecord[] }>(
    `/api/core/runs?kind=comfyui&pluginId=${encodeURIComponent(pluginId)}&limit=1`,
  );
  return res.runs[0] ?? null;
}

export async function saveComfyPreset(
  host: PluginClientHost,
  pluginId: string,
  input: { id: string; name: string; hardware: GpuTier; customNodes: ComfyCustomNodeSpec[] },
): Promise<{ preset: ComfyPreset; presets: ComfyPreset[] }> {
  return host.fetchJson<{ preset: ComfyPreset; presets: ComfyPreset[] }>(`/api/plugins/${pluginId}/presets`, {
    method: 'POST',
    body: JSON.stringify({ id: input.id, name: input.name, description: '', recommendedHardware: input.hardware, customNodes: input.customNodes }),
  });
}

export async function deleteComfyPreset(host: PluginClientHost, pluginId: string, id: string): Promise<ComfyPreset[]> {
  const res = await host.fetchJson<{ presets: ComfyPreset[] }>(
    `/api/plugins/${pluginId}/presets/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
  return res.presets ?? [];
}

export async function syncComfyLoras(
  host: PluginClientHost,
  pluginId: string,
  runId: string | undefined,
  loraPaths: string[],
  deliveries: DeliverySelection[] = [],
): Promise<number> {
  const validRunId = normalizeOptionalRunId(runId);
  const body = {
    ...(validRunId ? { runId: validRunId } : {}), loras: loraPaths,
    ...(deliveries.length === 1 ? { deliverySelection: deliveries[0] } : deliveries.length ? { deliverySelections: deliveries } : {}),
  };
  const res = await host.fetchJson<{ syncedCount: number }>(`/api/plugins/${pluginId}/sync-lora`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return res.syncedCount;
}

export async function restartComfyService(host: PluginClientHost, pluginId: string, runId?: string): Promise<RestartComfyResponse> {
  const validRunId = normalizeOptionalRunId(runId);
  const body = validRunId ? { runId: validRunId } : {};
  return host.fetchJson<RestartComfyResponse>(`/api/plugins/${pluginId}/restart-service`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function stopComfyRun(
  host: PluginClientHost,
  pluginId: string,
  runId: string | undefined,
  stopSession: boolean,
): Promise<StopComfyResponse> {
  const validRunId = normalizeOptionalRunId(runId);
  const body = validRunId ? { runId: validRunId, stopSession } : { stopSession };
  return host.fetchJson<StopComfyResponse>(`/api/plugins/${pluginId}/stop`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function confirmComfyDrive(host: PluginClientHost, pluginId: string, runId: string | undefined): Promise<void> {
  const validRunId = normalizeOptionalRunId(runId);
  const body = validRunId ? { runId: validRunId } : {};
  await host.fetchJson(`/api/plugins/${pluginId}/confirm-drive`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function launchComfyDesktop(host: PluginClientHost, pluginId: string): Promise<void> {
  await host.fetchJson(`/api/plugins/${pluginId}/launch-desktop`, { method: 'POST', body: '{}' });
}

export * from './comfyControlFeedback.js';
