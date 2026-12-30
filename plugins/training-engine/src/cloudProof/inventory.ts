import type { ModelPackMeta, StorageFavorite, VerifiedCloudModelFile } from '@stelaxis/plugin-sdk';
import { CatalogReader, basename, hash, isIndex, isWeight } from './catalog.js';
import { complete, componentConfigs, repositoryDescriptors, selectFiles, stageBasename } from './layout.js';
import { chooseFavorite, declared, manifestRole, originOf, type Origin } from './origins.js';
import type { CatalogFile, CatalogTree, CloudProofPorts } from './ports.js';
import { canonical, componentRole, family, filePath, rejected } from './schema.js';
import type { CloudConfirmation, ComponentRole, Family, Role } from './schema.js';

const variants: Record<string, ReadonlySet<string>> = {
  krea2:new Set(['raw']), moss_image:new Set(['base','sft','fp16_healed']), anima:new Set(['base','aesthetic','preview']),
};
const order = [...componentRole.options].sort();
const sortUnicode = (a: string, b: string) => Buffer.compare(Buffer.from(a),Buffer.from(b));

type ModelPack = {meta:ModelPackMeta; sha256:string; installationId:string; inspectionFamily?:unknown};
type FileSelection = {origin:Origin; tree:CatalogTree; file:CatalogFile};

const favoriteSnapshot = (value: StorageFavorite) => JSON.stringify([
  value.id,value.identity,value.asset,value.pairedAssets ?? [],value.category,value.family,value.variant,
]);
export type ComponentSummary = {filename?:string; precision?:string; bytes:number; architecture?:string};
export type Components = Record<string, ComponentSummary>;
export type CloudLayout = {
  roots: Record<string,string>; files: VerifiedCloudModelFile[]; components: Components;
  family: Family; artifactSha256: string; originSha256: string;
};

export function inspectionFamily(pack: ModelPack) {
  const metadata = pack.meta as ModelPackMeta & {inspectionFamily?:unknown};
  const checked = family.safeParse(pack.inspectionFamily ?? metadata.inspectionFamily ??
    (metadata.isBuiltin || metadata.execution === 'adapter' ? metadata.family : undefined));
  if (!checked.success) rejected('MODEL_CLOUD_FAMILY', '此模型包没有登记可训练的云端核验家族');
  return checked.data;
}

function assertVariant(pack: ModelPack, family: Family, value: CloudConfirmation['variant']) {
  const permitted = pack.meta.variants?.map((entry) => typeof entry === 'string' ? entry : entry.id);
  const builtin = Object.hasOwn(variants, family) ? variants[family] : undefined;
  if ((builtin && !builtin.has(value)) || (permitted?.length && !permitted.includes(value)))
    rejected('MODEL_CLOUD_VARIANT', '所选版本与模型包和运行时不匹配');
}

class Selections {
  private readonly favorites = new Map<string,string>();
  private readonly paired = new Map<ComponentRole, Origin>();
  private readonly explicit: Map<ComponentRole | 'repo', Role>;
  private readonly storage: NonNullable<ReturnType<CloudProofPorts['getStorage']>>;

  constructor(private readonly ports: CloudProofPorts, private readonly pack: ModelPack,
    private readonly request: CloudConfirmation, private readonly family: Family, private readonly signal: AbortSignal) {
    const storage = ports.getStorage();
    if (!storage) rejected('MODEL_CLOUD_STORAGE_UNAVAILABLE', '存储云插件当前不可用',503);
    this.storage = storage;
    this.explicit = new Map((Object.keys(request.sources) as Role[]).map((role) => [canonical(role),role]));
  }

  async load() {
    const origins = new Map<ComponentRole | 'repo', Origin>();
    const ordered = ['repo','transformer',...order.filter((item) => item !== 'transformer')] as const;
    for (const role of ordered) {
      const key = this.explicit.get(role);
      if (!key) continue;
      const pick = this.request.sources[key]!;
      if (pick.kind === 'declared_repo') {
        const asset = declared(this.pack.meta,role) ?? (role !== 'repo' ? declared(this.pack.meta,'repo') : undefined);
        if (!asset) rejected('MODEL_CLOUD_SOURCE', '模型包没有声明该组件的云端源');
        origins.set(role,await this.fromAsset(asset));
        continue;
      }
      if (pick.kind === 'catalog_file') {
        const {source,repo,revision,filename,fileId,requiresAuth} = pick;
        origins.set(role,{source,repo,revision,filename,fileId,requiresAuth:requiresAuth === true});
        continue;
      }
      this.signal.throwIfAborted();
      const {saved,asset:binding} = chooseFavorite(await this.storage.resolveStorageFavorite?.(pick.id) ?? null,pick,role,
        this.pack.meta.family,this.family,this.request.variant);
      const snapshot = favoriteSnapshot(saved);
      const previous = this.favorites.get(saved.id);
      if (previous && previous !== snapshot)
        rejected('MODEL_CLOUD_FAVORITE_CHANGED', '收藏在核验期间发生变化，请重新选择',409);
      this.favorites.set(saved.id,snapshot);
      const favorite = {id:pick.id,identity:pick.identity};
      origins.set(role,{...await this.fromAsset(binding),favorite});
      for (const asset of saved.pairedAssets ?? []) {
        const slot = componentRole.safeParse(manifestRole(asset));
        if (!slot.success || slot.data === 'transformer' || this.explicit.has(slot.data)) continue;
        const paired = this.paired.get(slot.data);
        if (paired?.favorite?.id === saved.id) continue;
        if (paired) rejected('MODEL_CLOUD_AMBIGUOUS', '多项收藏提供了同一配套组件，请明确选择');
        this.paired.set(slot.data,{...await this.fromAsset(asset),favorite});
      }
    }
    if (origins.get('repo')?.filename) rejected('MODEL_CLOUD_FILE', '单文件收藏请选择主干组件');
    return origins;
  }

  private async fromAsset(asset: Parameters<typeof originOf>[0]) {
    const resolveModel = this.ports.catalog.civitaiModelForVersion;
    if (asset.sourceType === 'civitai' && resolveModel) {
      const version = /^(?:https:\/\/civitai\.com\/api\/download\/models\/|civitai:)?(\d{1,24})(?:\?|$)/.exec(asset.repoOrUrl)?.[1];
      if (!version) rejected('MODEL_CLOUD_SOURCE', '无法核实 Civitai 收藏对应的模型版本');
      const model = await resolveModel(version,asset.requiresAuth,this.signal);
      return originOf(asset,model);
    }
    return originOf(asset);
  }

  async fallback(role: ComponentRole, whole?: Origin) {
    if (role === 'transformer' && whole) return whole;
    const asset = declared(this.pack.meta,role);
    const packRepo = whole ? undefined : declared(this.pack.meta,'repo');
    return this.paired.get(role) ?? (whole?.favorite ? whole : undefined) ?? (asset ? await this.fromAsset(asset) : undefined) ?? whole ??
      (packRepo ? await this.fromAsset(packRepo) : undefined);
  }

  async declaredSidecar(role: ComponentRole) {
    const asset = declared(this.pack.meta,role) ?? declared(this.pack.meta,'repo');
    return asset && asset.sourceType !== 'local_path' ? this.fromAsset(asset) : undefined;
  }

  async check() {
    this.signal.throwIfAborted();
    if (this.ports.getStorage() !== this.storage) rejected('MODEL_CLOUD_STORAGE_UNAVAILABLE', '存储插件已变化，需重新确认',409);
    for (const [id,snapshot] of this.favorites) {
      const current = await this.storage.resolveStorageFavorite?.(id);
      if (!current || favoriteSnapshot(current) !== snapshot)
        rejected('MODEL_CLOUD_FAVORITE_CHANGED', '收藏在核验期间发生变化，请重新选择',409);
    }
    this.signal.throwIfAborted();
    if (this.ports.getStorage() !== this.storage) rejected('MODEL_CLOUD_STORAGE_UNAVAILABLE', '存储插件已变化，需重新确认',409);
  }
}

export async function resolveCloudLayout(ports: CloudProofPorts, pack: ModelPack, request: CloudConfirmation,
  signal: AbortSignal, inspectHeaders: boolean): Promise<CloudLayout> {
  const family = inspectionFamily(pack);
  assertVariant(pack,family,request.variant);
  const choices = new Selections(ports,pack,request,family,signal);
  const origins = await choices.load();
  const reader = new CatalogReader(ports,signal,inspectHeaders);
  const whole = origins.get('repo');
  const roots: Record<string,string> = whole ? {repo:'repo'} : {};
  const files: VerifiedCloudModelFile[] = [];
  const components: Components = {};
  const repositoryMarkers: string[] = [];
  const revisions = new Map<string,string>();
  const required = new Set<ComponentRole>(['transformer','text_encoder','vae','tokenizer','scheduler']);
  if (family === 'anima') {
    required.add('t5_tokenizer');
    required.add('text_conditioner');
  }
  for (const asset of pack.meta.assets) {
    const role = componentRole.safeParse(manifestRole(asset));
    if (role.success && asset.required !== false) required.add(role.data);
    else if (!role.success && manifestRole(asset) !== 'repo' && asset.required !== false)
      rejected('MODEL_CLOUD_ROLE','模型包含当前运行时无法核验的必需组件');
  }

  const list = async (origin: Origin) => {
    const tree = await reader.tree(origin);
    revisions.set(JSON.stringify([origin.source,origin.repo,origin.revision,origin.requiresAuth]),tree.commit ?? tree.revision);
    return tree;
  };
  if (whole) {
    const tree = await list(whole);
    for (const name of repositoryDescriptors) {
      const marker = reader.files(tree,(file) => file === name);
      if (marker.length > 1) rejected('MODEL_CLOUD_COLLISION', '仓库描述文件重复');
      if (marker[0]) {
        files.push(await reader.publish(whole,tree,marker[0],'repo/'+name));
        repositoryMarkers.push(name);
      }
    }
    if (repositoryMarkers.length > 1) rejected('MODEL_CLOUD_COLLISION', '仓库声明了两个主加载描述，请选择分组件来源');
  }

  const slots = whole ? order : ['transformer',...order.filter((role) => role !== 'transformer')] as const;
  for (const role of slots) {
    const picked = origins.get(role);
    const origin = picked ?? await choices.fallback(role,whole);
    if (!origin) {
      if (required.has(role)) rejected('MODEL_CLOUD_COMPONENT','云端模型缺少组件 · '+role);
      continue;
    }
    const tree = await list(origin);
    const group = await selectFiles(reader,origin,tree,role);
    const selected: FileSelection[] = group.map((file) => ({origin,tree,file}));
    if (!selected.length && !required.has(role) && !picked) continue;
    const requiresConfig = role === 'vae' || role === 'text_encoder' ||
      (family === 'anima' && (role === 'transformer' || role === 'text_conditioner'));
    if (picked?.filename && requiresConfig && !group.some((file) => basename(file) === 'config.json')) {
      const fallback = await choices.declaredSidecar(role);
      if (fallback) {
        const configTree = await list(fallback);
        const configs = componentConfigs(reader,fallback,configTree,role);
        if (configs.length > 1) rejected('MODEL_CLOUD_AMBIGUOUS','模型包声明了多个可选配套配置 · '+role);
        if (configs[0]) selected.push({origin:fallback,tree:configTree,file:configs[0]});
      }
    }
    if (!complete(role,selected.map(({file}) => file),requiresConfig))
      rejected('MODEL_CLOUD_COMPONENT','所选组件缺少加载所需的权重、配置或分词文件 · '+role);
    const prefix = (whole ? 'repo/' : '')+role;
    if (!whole) roots[role] = prefix;
    if (files.length + selected.length > 512) rejected('MODEL_CLOUD_LIMIT','模型文件数超过 512');
    const published: Array<Awaited<ReturnType<CatalogReader['publish']>>> = [];
    const unindexed = !!origin.filename && !group.some((file) => isIndex(basename(file))) &&
      group.filter((file) => isWeight(basename(file))).length === 1;
    const name = (row: FileSelection) => stageBasename(role,row.file,unindexed);
    for (const row of selected.sort((a,b) => sortUnicode(name(a),name(b)))) {
      const relative = filePath.parse(prefix+'/'+name(row));
      published.push(await reader.publish(row.origin,row.tree,row.file,relative));
    }
    const selectedWeight = published.find((file) => file.asset.filename === origin.filename) ??
      published.find((file) => isWeight(file.relative)) ?? published[0]!;
    const total = published.reduce((bytes,file) => bytes + file.bytes,0);
    if (!Number.isSafeInteger(total)) rejected('MODEL_CLOUD_LIMIT','组件文件体积超出可核验范围');
    components[role] = {filename:selectedWeight.asset.filename,bytes:total,
      precision:selectedWeight.precision,architecture:selectedWeight.architecture};
    const alias = Object.keys(request.sources).find((name) => name !== role && canonical(name as Role) === role);
    if (alias) components[alias] = components[role]!;
    files.push(...published.map(({relative,bytes,sha256,asset,favorite}) =>
      ({relative,bytes,sha256,asset,...(favorite ? {favorite} : {})})));
  }

  await choices.check();
  const artifactSha256 = hash(JSON.stringify([family,files.map((file) =>
    [whole ? file.relative.slice('repo/'.length) : file.relative,file.bytes,file.sha256])]));
  const originSha256 = hash(JSON.stringify([Object.entries(roots),Array.from(revisions).sort(),
    files.map((file) => [file.relative,file.bytes,file.sha256,file.asset,file.favorite ?? null])]));
  if (whole) {
    const bytes = files.reduce((size,file) => size + file.bytes,0);
    if (!Number.isSafeInteger(bytes)) rejected('MODEL_CLOUD_LIMIT','模型文件体积超出可核验范围');
    components.repo = {bytes};
  }
  return {roots,files,components,family,artifactSha256,originSha256};
}
