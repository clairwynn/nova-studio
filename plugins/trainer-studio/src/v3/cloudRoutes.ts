import type { CachedModelEntry, PluginContext, StorageCloudProvider } from '@stelaxis/plugin-sdk';
import { manifestModelRole } from './modelRoles.js';

export type SourcePlace = 'cloud' | 'local' | 'drive' | 'session';
interface CachedRow { sourceType:string; repoOrUrl:string; revision:string; filename:string; sha256:string; place:Exclude<SourcePlace,'cloud'> }

const str = (v: unknown) => typeof v === 'string' ? v.trim() : '';
function cachePlaceFor(storage: StorageCloudProvider, location: string): Exclude<SourcePlace, 'cloud'> {
  if (storage.getLocalCacheDirectory?.() || storage.getCacheMode?.() === 'local') return 'local';
  if (storage.getCacheMode?.() === 'remote_drive' || location.startsWith('/content/drive/')) return 'drive';
  return 'session';
}
function normalizeCached(storage: StorageCloudProvider, entries: CachedModelEntry[]): CachedRow[] {
  return entries.map((entry) => {
    const raw: Record<string, unknown> = { ...entry };
    return {
      sourceType: str(raw.sourceType).toLowerCase(),
      repoOrUrl: str(entry.repoOrUrl),
      revision: str(raw.revision),
      filename: str(raw.filename),
      sha256: str(raw.sha256).toLowerCase(),
      place: cachePlaceFor(storage, str(entry.location)),
    };
  }).filter((row) => Boolean(row.repoOrUrl));
}
function matchPlace(cached: CachedRow[], asset: { sourceType?: string; repoOrUrl?: string; revision?: string; filename?: string; sha256?: string }): SourcePlace {
  const st = str(asset.sourceType).toLowerCase(), repo = str(asset.repoOrUrl), rev = str(asset.revision) || 'main';
  const file = str(asset.filename), sha = str(asset.sha256).toLowerCase();
  const hit = cached.find((row) => {
    if (!repo || row.repoOrUrl !== repo) return false;
    if (row.sourceType && st && row.sourceType !== st) return false;
    if (row.revision && rev && row.revision !== rev) return false;
    if (row.filename !== file) return false;
    if (sha && row.sha256 !== sha) return false;
    return true;
  });
  return hit?.place ?? 'cloud';
}

export function registerCloudRoutes(ctx:PluginContext){
  ctx.registerRoute({method:'GET',path:'/v3/model-sources',async handler(req){
    try{
      const storage=ctx.registry.getStorageProvider();
      if(!storage?.listModelSources)return {body:{items:[],cached:[]}};
      const [sources, rawCached] = await Promise.all([
        storage.listModelSources(),
        storage.listCachedModels ? storage.listCachedModels().catch(() => [] as CachedModelEntry[]) : Promise.resolve([] as CachedModelEntry[]),
      ]);
      req.signal.throwIfAborted();
      const cached = normalizeCached(storage, rawCached);
      return {body:{
        items:sources.filter(source=>source.asset.sourceType!=='local_path').map(source=>({
          id:source.id,identity:source.identity,name:source.name,category:source.category,role:manifestModelRole(source.asset),
          revision:source.asset.revision,filename:source.asset.filename,bytes:source.asset.approxBytes,
          requiresAuth:source.asset.requiresAuth,precision:source.precision,family:source.family,architecture:source.architecture,
          pairedRoles:[...new Set(source.pairedAssets?.map(manifestModelRole)??[])],
          place:matchPlace(cached,source.asset),
        })),
        cached:cached.map(({repoOrUrl,revision,filename,place})=>({repoOrUrl,revision,filename,place})),
      }};
    }catch{return {status:409,body:{error:'无法读取已登记的模型来源'}};}
  }});
}
