import { computeSessionKey, VALID_GPU_TIERS, type DatasetProvider, type DatasetRecord, type GpuTier, type PluginContext } from '@stelaxis/plugin-sdk';
import { nativeId } from './prepare.js';
import { text } from './compute.js';
import { hourlyQuote, type RateSource } from './pricing.js';
import { providerMinimum, publicTierLimits } from '../fallbackLimits.js';
import { resolveGpuVramGb } from '../requestSchemas.js';

async function album(provider: DatasetProvider, row: DatasetRecord) {
  const summary = {
    id:row.id, name:row.name, provider:provider.id, images:0, videos:0, paired:false, broken:false, review:false,
    missing:0, corrupted:0, unpaired:0, pairs:0, clips:0, small:0, transparent:0,
  };
  if ('broken' in row && row.broken) return { ...summary, broken:true };
  if (!provider.listMedia) return { ...summary, images:row.fileCount, review:true };
  try {
    const media = await provider.listMedia(row.id);
    const dimensions = new Map<string,number>();
    let cover:string|undefined;
    for (const item of media) {
      if (item.kind === 'pair'||item.unpaired)summary.paired=true;
      if (item.kind === 'pair') summary.pairs++;
      if (item.kind === 'video' && (item.range || 'rangeError' in item && item.rangeError)) summary.clips++;
      if (item.unpaired) summary.unpaired++;
      if (item.corrupted) summary.corrupted++;
      if (item.lowRes) summary.small++;
      if (item.transparent) summary.transparent++;
      if (item.captionStatus === 'missing' || item.captionStatus === 'empty') summary.missing++;
      if (item.kind === 'video') summary.videos++;
      else {
        summary.images++;
        if (!item.corrupted) cover ??= item.filename;
        if (item.width && item.height) {
          const pixels = item.width + ' × ' + item.height;
          dimensions.set(pixels, 1 + (dimensions.get(pixels) ?? 0));
        }
      }
      if (item.corrupted || item.unpaired || item.lowRes || item.transparent || item.captionStatus !== 'ok') summary.review = true;
    }
    return { ...summary, cover, resolution:[...dimensions].sort((a,b)=>b[1]-a[1])[0]?.[0] };
  } catch { return { ...summary, broken:true }; }
}

export async function workbenchCatalog(ctx:PluginContext, signal:AbortSignal) {
  const { registry } = ctx;
  const albums = [];
  let albumError:string|undefined;
  for (const provider of registry.listDatasetProviders()) {
    try {
      const list = await provider.listDatasets();
      for (const row of list) {
        signal.throwIfAborted();
        albums.push(await album(provider,row));
      }
    } catch {
      signal.throwIfAborted();
      albumError = '部分相册无法读取，请检查数据集插件';
    }
  }
  const trainer = registry.getTrainingEngine(nativeId);
  const store = registry.getStorageProvider();
  const tiers = VALID_GPU_TIERS.filter(t=>t!=='V5E1' && t!=='V6E1');
  const providers = registry.listComputeProviders().map(p => ({
    id:p.id, name:p.displayName, mount:!!p.mountStorage,
    tiers, fallbackVramMib: publicTierLimits(tiers, p.fallbackVramMib),
    largerTierVramMib: publicTierLimits(tiers, p.largerTierVramMib),
    defaultMinVramMib: providerMinimum(p.defaultMinVramMib),
  }));
  return { albums, providers, albumError, packs:await trainer?.listModelPacks?.()??[], engine:!!trainer,
    storage:!!store, drive:store?.getCacheMode?.()==='remote_drive',
    workflow:!!registry.listWorkflowPorts().length, comfy:registry.listComfyWorkloads?.()[0]?.id??null };
}

export async function hardwareStatus(ctx:PluginContext, input:Record<string,unknown>, signal:AbortSignal) {
  const provider = ctx.registry.getComputeProvider(text(input.providerId));
  if (!provider) throw new Error('算力插件未启用');
  const snapshot = await provider.getOverview({ bypassCache:input.refresh===true });
  signal.throwIfAborted();
  const account = snapshot.accounts.find(a=>a.active&&a.id===snapshot.activeAccountId);
  const stale = !!(account?.usageStale || account?.stale);
  const balance = !stale && typeof account?.balanceCu==='number' && Number.isFinite(account.balanceCu) ? account.balanceCu : null;
  const usable = snapshot.connected && snapshot.canMutate && snapshot.sessionsFresh===true && !!account;
  const rates:Partial<Record<GpuTier,number>> = {};
  const rateSources:Partial<Record<GpuTier,RateSource>> = {};
  const largerRates:Partial<Record<GpuTier,ReturnType<typeof hourlyQuote>>> = {};
  for (const tier of VALID_GPU_TIERS) {
    if (tier === 'V5E1' || tier === 'V6E1') continue;
    const quote = hourlyQuote(provider, snapshot, tier);
    const larger = provider.largerTierVramMib?.[tier];
    const ordinary = resolveGpuVramGb(tier) * 1024;
    if (larger && Number.isSafeInteger(larger) && larger > ordinary) {
      largerRates[tier] = hourlyQuote(provider, snapshot, tier, undefined, { minimum: ordinary + 1, reference: larger });
    }
    if (quote.rate !== null) { rates[tier] = quote.rate; rateSources[tier] = quote.rateSource; }
  }
  const sessions = snapshot.sessions.filter(s=>account && s.accountId===account.id &&
    s.providerId===provider.id && s.status==='running').map(s=>{
    const lock = ctx.runs.getSessionLockOwner?.(computeSessionKey(s)) ?? s.lockOwner;
    const tier = VALID_GPU_TIERS.find(t=>t===s.hardware);
    const quote = tier && hourlyQuote(provider, snapshot, tier, s);
    const blockedReason = lock ? '被任务 ' + lock.label + ' 占用' : s.unmanaged ? '会话未纳管'
      : !tier || tier==='V5E1' || tier==='V6E1' ? '训练器不支持此硬件档位'
      : !s.endpoint ? '会话缺少端点' : !s.startedAt ? '会话身份未确认' : !usable ? '会话状态尚未刷新' : '';
    return { id:s.id, hardware:s.hardware, name:s.name, gpuName:s.gpuName, vram:s.vramMib,
      rate:quote?.rate, rateSource:quote?.rateSource, lock:lock?.label, blocked:!!blockedReason, blockedReason:blockedReason || undefined };
  });
  return { usable, accountId:account?.id, accountName:account?.label, accountEmail:account?.email, balance, stale, rates, rateSources, sessions,
    defaultMinVramMib: providerMinimum(provider.defaultMinVramMib), largerRates,
    message:usable?undefined:!snapshot.connected?'尚未连接算力':'账号或会话状态待刷新' };
}
