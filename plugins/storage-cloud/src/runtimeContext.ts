import type { ComputeSession, ModelAssetSource, PluginContext } from '@nova/plugin-sdk';
import { clampConcurrency } from './remoteDownloader.js';
import { resolveHfEndpoint, sanitizeSecretText } from './sources.js';
import {
  DEFAULT_DOWNLOAD_CONCURRENCY,
  DEFAULT_HF_ENDPOINT,
  HF_MIRROR_ENDPOINT,
  type ActiveSessionBrief,
  type SourceProviderStatus,
  type StorageCloudSettings,
} from './types.js';

export function readStorageSettings(ctx: PluginContext): StorageCloudSettings {
  const rawEndpoint = String(ctx.settings.get<string>('hfEndpoint', DEFAULT_HF_ENDPOINT) ?? '').trim();
  let hfEndpoint = DEFAULT_HF_ENDPOINT;
  if (rawEndpoint) {
    try {
      hfEndpoint = resolveHfEndpoint(rawEndpoint, false);
    } catch {
      hfEndpoint = DEFAULT_HF_ENDPOINT;
    }
  }
  const rawConc = Number(ctx.settings.get<number>('downloadConcurrency', DEFAULT_DOWNLOAD_CONCURRENCY));
  return {
    hfEndpoint,
    civitaiToken: String(ctx.settings.get<string>('civitaiToken', '') ?? '').trim(),
    modelscopeToken: String(ctx.settings.get<string>('modelscopeToken', '') ?? '').trim(),
    downloadConcurrency: clampConcurrency(rawConc),
  };
}

export function readCoreHfToken(ctx: PluginContext): string {
  return String(ctx.settings.getCore<string>('hfToken', '') ?? '').trim();
}

export function pickTokenForSource(
  sourceType: ModelAssetSource['sourceType'],
  ctx: PluginContext,
  settings: StorageCloudSettings,
): string | undefined {
  if (sourceType === 'huggingface') return readCoreHfToken(ctx) || undefined;
  if (sourceType === 'modelscope') return settings.modelscopeToken || undefined;
  if (sourceType === 'civitai') return settings.civitaiToken || undefined;
  return undefined;
}

export async function listActiveSessions(ctx: PluginContext): Promise<{
  computeAvailable: boolean;
  activeSessions: ActiveSessionBrief[];
}> {
  const providers = ctx.registry.listComputeProviders();
  if (providers.length === 0) return { computeAvailable: false, activeSessions: [] };
  const activeSessions: ActiveSessionBrief[] = [];
  await Promise.allSettled(
    providers.map(async (provider) => {
      const overview = await provider.getOverview();
      for (const s of overview.sessions) {
        if (s.status === 'running') {
          activeSessions.push({
            id: s.id,
            name: s.name,
            providerId: s.providerId || provider.id,
            hardware: s.hardware,
            status: s.status,
          });
        }
      }
    }),
  );
  return { computeAvailable: true, activeSessions };
}

export async function buildSourceProviderStatus(ctx: PluginContext): Promise<SourceProviderStatus> {
  const settings = readStorageSettings(ctx);
  const { computeAvailable, activeSessions } = await listActiveSessions(ctx);
  return {
    hfEndpoint: settings.hfEndpoint,
    usingMirror: settings.hfEndpoint === HF_MIRROR_ENDPOINT,
    hfTokenConfigured: readCoreHfToken(ctx).length > 0,
    modelscopeTokenConfigured: settings.modelscopeToken.length > 0,
    civitaiTokenConfigured: settings.civitaiToken.length > 0,
    downloadConcurrency: settings.downloadConcurrency,
    computeAvailable,
    activeSessions,
  };
}

export async function resolveTargetSession(
  ctx: PluginContext,
  opts: { providerId?: string; sessionId?: string; sessionName?: string },
): Promise<{ providerId: string; session: ComputeSession } | { error: string }> {
  const provider = ctx.registry.getComputeProvider(opts.providerId);
  if (!provider) {
    return { error: '当前未启用云端算力提供器，无法执行云端模型直下' };
  }
  let overview;
  try {
    overview = await provider.getOverview();
  } catch (err) {
    const detail = sanitizeSecretText(err instanceof Error ? err.message : String(err));
    return { error: `获取云端算力会话失败：${detail}` };
  }
  const sessions = overview.sessions ?? [];
  const requestedId = opts.sessionId?.trim();
  const requestedName = opts.sessionName?.trim();

  if (requestedId) {
    const byId = sessions.find((s) => s.id === requestedId);
    if (!byId) {
      return { error: `指定的云端算力会话（ID: ${sanitizeSecretText(requestedId)}）不存在，已拒绝回落到其他会话` };
    }
    if (byId.status !== 'running') {
      return {
        error: `指定的云端算力会话（ID: ${sanitizeSecretText(requestedId)}）当前未处于运行中状态（${byId.status}）`,
      };
    }
    if (requestedName && byId.name !== requestedName) {
      return {
        error: `指定的云端算力会话（ID: ${sanitizeSecretText(requestedId)}）名称与请求的 sessionName 不一致，已拒绝回落`,
      };
    }
    return { providerId: byId.providerId || provider.id, session: byId };
  }

  const running = sessions.filter((s) => s.status === 'running');
  if (running.length === 0) {
    return { error: '当前没有运行中的云端算力会话，请先开启云端 GPU 会话' };
  }
  if (requestedName) {
    const nameMatches = running.filter((s) => s.name === requestedName);
    if (nameMatches.length === 0) {
      return { error: '指定的云端算力会话不存在或未处于运行中状态' };
    }
    if (nameMatches.length > 1) {
      return {
        error: `存在多个同名运行中会话（${sanitizeSecretText(requestedName)}），请显式指定 sessionId`,
      };
    }
    const matched = nameMatches[0]!;
    return { providerId: matched.providerId || provider.id, session: matched };
  }
  const first = running[0]!;
  return { providerId: first.providerId || provider.id, session: first };
}
