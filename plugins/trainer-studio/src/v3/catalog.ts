import { computeSessionKey, VALID_GPU_TIERS, type DatasetProvider, type DatasetRecord, type GpuTier, type PluginContext } from '@stelaxis/plugin-sdk';
import { nativeId } from './prepare.js';
import { text } from './compute.js';

async function album(provider: DatasetProvider, row: DatasetRecord) {
  const summary = {
    id:row.id, name:row.name, provider:provider.id, images:0, videos:0, paired:false, broken:false, review:false,
    missing:0, corrupted:0, unpaired:0, small:0, transparent:0,
  };
  if ('broken' in row && row.broken) return { ...summary, broken:true };
  if (!provider.listMedia) return { ...summary, images:row.fileCount, review:true };
  try {
    const media = await provider.listMedia(row.id);
    const dimensions = new Map<string,number>();
    let cover:string|undefined;
    for (const item of media) {
      if (item.kind === 'pair'||item.unpaired)summary.paired=true;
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
  const providers = registry.listComputeProviders().map(p => ({
    id:p.id, name:p.displayName, mount:!!p.mountStorage,
    tiers: VALID_GPU_TIERS.filter(t=>t!=='V5E1' && t!=='V6E1'),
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
  const sessions = snapshot.sessions.filter(s=>account && s.accountId===account.id &&
    s.providerId===provider.id && s.status==='running').map(s=>{
    const lock = ctx.runs.getSessionLockOwner?.(computeSessionKey(s)) ?? s.lockOwner;
    const rate = s.estimatedRateCuPerHour;
    const tier = VALID_GPU_TIERS.find(t=>t===s.hardware);
    if (tier && typeof rate==='number' && Number.isFinite(rate) && rate>=0) rates[tier] = rate;
    const blockedReason = lock ? '被任务 ' + lock.label + ' 占用' : s.unmanaged ? '会话未纳管'
      : !s.endpoint ? '会话缺少端点' : !s.startedAt ? '会话身份未确认' : !usable ? '会话状态尚未刷新' : '';
    return { id:s.id, hardware:s.hardware, name:s.name, gpuName:s.gpuName, vram:s.vramMib,
      lock:lock?.label, blocked:!!blockedReason, blockedReason:blockedReason || undefined };
  });
  return { usable, accountId:account?.id, accountName:account?.label, accountEmail:account?.email, balance, stale, rates, sessions,
    message:usable?undefined:!snapshot.connected?'尚未连接算力':'账号或会话状态待刷新' };
}
