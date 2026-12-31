import type { GpuTier, ModelPackMeta, PluginClientHost, RunRecord, TrainingHandoff } from '@stelaxis/plugin-sdk';

export type Host = PluginClientHost;
export type Data = Record<string, unknown>;
export type Mode = 'engine' | 'script';
export type Format = 'json' | 'yaml' | 'toml';
export type GroupTab = 'basic' | 'network_data' | 'optim_loss' | 'memory_speed' | 'sample_save' | 'hooks';
export type Tab = 'core' | GroupTab;
export const categories: Record<Tab,string> = {
  core:'核心',
  basic:'基础', network_data:'网络与数据', optim_loss:'优化与损失',
  memory_speed:'显存与速度', sample_save:'采样与保存', hooks:'脚本钩子',
};
export const engineId = 'stelaxis.training-engine';
export const studioId = 'stelaxis.trainer-studio';
export const datasetId = 'stelaxis.dataset-studio';
export const workflowId = 'stelaxis.workflow-automation';
export const storageId = 'stelaxis.storage-cloud';
export const plug = (id: string) => '/api/plugins/' + id;
export const studio = plug(studioId);
export const engine = plug(engineId);
export const post = (data: unknown = {}): RequestInit => ({ method:'POST', body:JSON.stringify(data) });
export const obj = (v: unknown): Data => v && typeof v === 'object' && !Array.isArray(v) ? v as Data : {};
export const rows = (v: unknown): Data[] => Array.isArray(v) ? v.map(obj) : [];
export const value = (v: unknown, fallback = '') => typeof v === 'string' ? v : fallback;
export const numeric = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;
export function failure(e: unknown) {
  const data = obj(e);
  const detail = obj(data.body ?? data.data ?? data.payload);
  return value(detail.error) || value(detail.message) || value(data.message) || '暂时无法完成操作';
}
export const get = (root: Data, key: string): unknown =>
  key.split('.').reduce<unknown>((node, part) => obj(node)[part], root);
export function update(root: Data, key: string, next: unknown): Data {
  const [part, ...rest] = key.split('.');
  if (!part || ['__proto__','constructor','prototype'].includes(part)) throw new Error('无效字段');
  const copy = { ...root };
  if (rest.length) copy[part] = update(obj(copy[part]), rest.join('.'), next);
  else if (next === undefined) delete copy[part];
  else copy[part] = next;
  return copy;
}
export function locked(cfg: Data) { return obj(cfg.rawOverride).locked === true; }
export interface Evidence {
  proofId:string; sha256:string; variant:string; derivative:string; source:string; modelPackId:string;
}
export interface Settings {
  providerId:string; hardware:GpuTier; fallbackTiers?:GpuTier[]; minVramMib:number; cache:boolean; mirror:boolean; useDrive:boolean;
  driveSubdir:string; smoke:boolean; autoStopOnFinish:boolean; prepareEnv:boolean; autoRelayOnDisconnect:boolean;
  datasetProviderId:string; reuseSession?:string; expectedAccountId?:string;
  favorite?:{id:string;identity:string;name:string;revision:string;filename?:string;sha256?:string};
  modelSourceMode?:'local'|'cloud'; modelSources?:import('./modelSources.js').CloudSelections;
  modelComponents?:Record<string,import('./modelSources.js').ComponentInfo>;
  initSha256?:string; evidence?:Evidence; handoff?:TrainingHandoff; handoffArtifactId?:string; assets:Record<string,string>; pendingAssets?:Record<string,string>;
}
export interface Sheet { config:Data; settings:Settings }
export interface Draft { mode:Mode; updatedAt:number; engine:Sheet; script:Sheet }
export interface Preset {
  id:string; name:string; group?:GroupTab; mode?:Mode; modelPackId?:string; updatedAt:number;
}
export interface Initial {
  scope:string; draft:Draft|null; presets:Preset[]; defaults:{engine:Data;script:Data;dataset:Data};
}
export interface Provider {
  id:string; name:string; mount:boolean; tiers:GpuTier[];
  fallbackVramMib?:Readonly<Partial<Record<GpuTier,number>>>;
  largerTierVramMib?:Readonly<Partial<Record<GpuTier,number>>>;
  defaultMinVramMib?:number;
}
export interface Album {
  id:string; name:string; cover?:string; images:number; videos:number; paired?:boolean; resolution?:string;
  broken:boolean; review:boolean; provider:string;
  missing?:number; corrupted?:number; unpaired?:number; pairs?:number; clips?:number; small?:number; transparent?:number;
}
export interface Catalog {
  albums: Album[]; packs: ModelPackMeta[]; providers:Provider[]; storage:boolean; drive:boolean;
  workflow:boolean; comfy:string|null; engine:boolean; albumError?:string;
}
export interface Hardware {
  defaultMinVramMib?:number;
  largerRates?:Partial<Record<GpuTier,{rate:number|null;rateSource?:'session'|'reference'}>>;
  usable:boolean; accountId?:string; accountEmail?:string; accountName?:string; rates?:Partial<Record<GpuTier,number>>; balance:number|null; stale:boolean; message?:string;
  rateSources?:Partial<Record<GpuTier,'session'|'reference'>>;
  sessions:{ id:string; name:string; hardware:string; gpuName?:string; vram?:number; lock?:string; blocked:boolean;
    blockedReason?:string; rate?:number|null; rateSource?:'session'|'reference' }[];
}
export interface Form {
  host:Host; mode:Mode; sheet:Sheet; catalog:Catalog; defaults:Initial['defaults'];
  change:(mutate:(s:Sheet)=>Sheet)=>void;
  set:(key:string, next:unknown)=>void; options:(next:Partial<Settings>)=>void;
  disabled:boolean; validation?:import('./request.js').Validation;
}
export const startSettings = (catalog:Catalog, hardware:GpuTier):Settings => ({
  providerId:catalog.providers[0]?.id??'', hardware, minVramMib:0, cache:catalog.storage, mirror:false,
  useDrive:false, driveSubdir:'Stelaxis', autoStopOnFinish:false, prepareEnv:false, autoRelayOnDisconnect:false,
  smoke:false, datasetProviderId:datasetId, assets:{},
});
export function makeDraft(initial: Initial, catalog: Catalog): Draft {
  const { engine:train, script } = initial.defaults;
  return { mode:'engine', updatedAt:0,
    engine:{config:train,settings:startSettings(catalog,catalog.packs.find(p=>p.id===train.modelPackId)?.defaultHardware??'L4')},
    script:{config:script,settings:startSettings(catalog,'L4')} };
}
export function readOnly(run:RunRecord) {
  return run.legacyReadOnly === true || run.engineId !== engineId || Number(obj(obj(run.config.extraConfig).stelaxisV3).schemaVersion)!==3;
}
export function isProtected(hw:string) { return /G4|RTX\s*PRO\s*6000/i.test(hw); }
