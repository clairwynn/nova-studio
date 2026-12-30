import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  CapabilityRegistry, ModelPackMeta, ModelPackSource, ModelPackUpdate, ResourceReference,
  ScopedEventBus, TrainingEngineV3Extensions,
} from '@stelaxis/plugin-sdk';
import { ensureDirectory, readPackDirectory, removeScratch, verifyPackFiles } from './packFiles.js';
import {
  confirmPack, describePack, revokePack, type ModelPackReview, type PackConfirmation,
} from './packIdentity.js';
import { createPublicGitAdapter, gitFailure, packCommitUrl, revisionSchema, type GitArchiveAdapter } from './packGit.js';
import { BUILTIN_IDS, PackError, PackIdSchema, parsePackSource, rejectPath, requirePackId } from './packSecurity.js';
import {loadPackSource} from './packSource.js';
import {capability,type InspectionFamily} from './packCapabilities.js';
import {PackInventory,damagedFingerprint} from './packInventory.js';
import {PackUpgrades,stagePack} from './packStaging.js';
import {previewPackFile} from './packPreview.js';

export { PackError } from './packSecurity.js';
export type { ModelPackReview, PackConfirmation, PackProvenance } from './packIdentity.js';
export type { GitArchiveAdapter } from './packGit.js';

export interface ModelPackStoreOptions {
  builtinDir: string;
  userDir: string;
  registry: Pick<CapabilityRegistry, 'listResourceRefs'>;
  events: Pick<ScopedEventBus, 'emit'>;
  git?: GitArchiveAdapter;
}

export interface TrainingPackSnapshot extends ModelPackReview {
  directory: string;
  contents: ReadonlyMap<string, Buffer>;
  inspectionFamily?:InspectionFamily;
}

const builtins: ReadonlySet<string> = new Set(BUILTIN_IDS);
const exists = (target: string) => !!fs.lstatSync(target, { throwIfNoEntry: false });
const same = (name: string) => name.normalize('NFKC').toLowerCase();

function noOverwrite(folder: string, id: string): void {
  if (builtins.has(id)) throw new PackError('PACK_BUILTIN', '不能覆盖或删除内置模型包', 409);
  if (exists(folder) && fs.readdirSync(folder).some((entry) => same(entry) === id)) {
    throw new PackError('PACK_EXISTS', '同名模型包已存在', 409);
  }
}

function asPackError(error: unknown): PackError {
  if (error instanceof PackError) return error;
  return new PackError('PACK_IO_ERROR', '模型包未能安全读取或保存', 422);
}

type StoreContract = Pick<TrainingEngineV3Extensions,
  'listModelPacks' | 'importModelPack' | 'deleteModelPack' | 'checkModelPackUpdates'>;

export class ModelPackStore implements StoreContract {
  private readonly builtin: string;
  private readonly users: string;
  private readonly git: GitArchiveAdapter;
  private readonly inventory=new PackInventory();
  private readonly upgrades:PackUpgrades;

  constructor(private readonly options: ModelPackStoreOptions) {
    this.builtin = path.resolve(options.builtinDir);
    this.users = path.resolve(options.userDir);
    const dirs = [this.builtin, this.users].map((dir) => same(dir + path.sep));
    if (dirs[0]!.startsWith(dirs[1]!) || dirs[1]!.startsWith(dirs[0]!)) rejectPath();
    this.git = options.git ?? createPublicGitAdapter();
    this.upgrades=new PackUpgrades(this.users,id=>this.snapshot(id));
  }

  private emitChange(): void {
    this.options.events.emit({ type: 'train.model_pack.changed' });
  }

  private snapshot(packId: string): TrainingPackSnapshot {
    const id = requirePackId(packId);
    const builtin = builtins.has(id);
    const directory = path.join(builtin ? this.builtin : this.users, id);
    try {
      if (!exists(directory)) throw new PackError('PACK_NOT_FOUND', '找不到模型包', 404);
      const checked = verifyPackFiles(readPackDirectory(directory, !builtin, builtin));
      if (checked.meta.id !== id || (builtin && checked.meta.family !== id)) {
        throw new PackError('PACK_ID_MISMATCH', '模型包目录标识与清单不一致');
      }
      const review = describePack(this.users, directory, checked, builtin);
      const {inspectionFamily,execution}=capability(review.meta);
      return {...review,meta:{...review.meta,inspectionFamily,execution,trust:builtin?'builtin':review.approved?'approved':'pending'},
        inspectionFamily,contents:checked.contents,directory};
    } catch (error) { throw asPackError(error); }
  }

  async reviewModelPack(packId: string): Promise<ModelPackReview> {
    const { directory: _root, contents: _data,inspectionFamily:_profile, ...review } = this.snapshot(packId);
    return review;
  }

  async confirmModelPack(input: PackConfirmation): Promise<ModelPackReview> {
    try {
      const current = this.snapshot(input?.packId);
      confirmPack(this.users, current, input);
      if (!current.approved) this.emitChange();
      return await this.reviewModelPack(input.packId);
    } catch (error) { throw asPackError(error); }
  }

  /** Consumers must use contents, not re-open files by path after this check. */
  resolveForTrainingSync(packId: string): TrainingPackSnapshot {
    const pack = this.snapshot(packId);
    const executable = Boolean(pack.inspectionFamily) ||
      (pack.meta.execution === 'adapter' && pack.contents.has('adapter.py'));
    if (!executable) throw new PackError('PACK_RUNTIME_UNSUPPORTED','该包当前仅可浏览资料或导出脚本模板',422);
    if (!pack.approved) throw new PackError('PACK_CONFIRMATION_REQUIRED', '使用外部模型包前需确认来源和文件摘要', 409);
    if (pack.meta.execution === 'declarative' && pack.inspectionFamily) {
      const trusted=this.snapshot(pack.inspectionFamily);
      const files=new Map(pack.contents);
      for(const [name,bytes] of trusted.contents)if(name.endsWith('.py'))files.set(name,bytes);
      return {...pack,contents:files};
    }
    return pack;
  }

  async resolveForTraining(packId: string): Promise<ModelPackReview & { directory: string }> {
    const { contents: _data, ...resolved } = this.resolveForTrainingSync(packId);
    return resolved;
  }

  listCatalog(){return this.inventory.list(this.builtin,this.users,builtins);}

  async listModelPacks():Promise<ModelPackMeta[]>{return (await this.listCatalog()).packs;}

  preview(packId:string,file:string,candidateId?:string){
    const live=candidateId?this.upgrades.content(candidateId):undefined;
    if(live&&live.review.meta.id!==packId)throw new PackError('PACK_NOT_FOUND','模型包不存在',404);
    const snapshot=live?.checked??this.snapshot(packId);
    return previewPackFile(snapshot.contents,file);
  }

  exportTemplate(packId:string){
    const current=this.snapshot(packId),filename=current.meta.templateFile;
    if(!filename)throw new PackError('PACK_TEMPLATE_MISSING','模型包未声明脚本模板',404);
    return previewPackFile(current.contents,filename,1024*1024);
  }

  async revoke(packId:string,input:{installationId:string;sha256:string}){
    const current=this.snapshot(packId);
    if(current.meta.isBuiltin||current.installationId!==input.installationId||current.sha256!==input.sha256)
      throw new PackError('PACK_CONSENT_MISMATCH','模型包身份已变化或为内置包',409);
    revokePack(this.users,current);
    if(current.approved)this.emitChange();
    return this.reviewModelPack(packId);
  }

  stageUpgrade(id:string,source?:ModelPackSource){
    return this.upgrades.stage(id,async()=>{
      const installed=this.snapshot(id).source;
      if(source)return loadPackSource(parsePackSource(source),this.git);
      if(installed.kind!=='git')throw new PackError('PACK_SOURCE_REQUIRED','请提供新版目录或 ZIP');
      return loadPackSource({kind:'git',pathOrUrl:installed.label,ref:installed.ref},this.git);
    });
  }

  commitUpgrade(id:string,candidateId:string,input:PackConfirmation){
    try{
      const result=this.upgrades.commit(id,candidateId,input);
      this.emitChange();return result;
    }catch(error){throw asPackError(error);}
  }
  discardUpgrade(candidateId:string){return this.upgrades.discard(candidateId);}
  dispose(){this.upgrades.dispose();}

  private async damagedTarget(id:string,fingerprint:string){
    if(builtins.has(id))throw new PackError('PACK_BUILTIN','不能移除内置模型包',409);
    const match=()=>this.listCatalog().then(snapshot=>snapshot.damagedPacks.some(pack=>
      pack.id===id&&pack.removable&&pack.fingerprint===fingerprint));
    if(!await match())throw new PackError('PACK_CHANGED','损坏包已变化，请刷新',409);
    await this.requireUnused(id);
    if(!await match())throw new PackError('PACK_CHANGED','损坏包已变化，请刷新',409);
    const target=path.join(this.users,requirePackId(id));
    if(damagedFingerprint(target)!==fingerprint||fs.lstatSync(target).isSymbolicLink())rejectPath();
    return target;
  }

  async isolateDamaged(id:string,fingerprint:string){
    const target=await this.damagedTarget(id,fingerprint);
    const folder=path.join(this.users,'.quarantine-'+randomUUID());
    fs.renameSync(target,folder);
    this.emitChange();
    return {path:folder};
  }

  async recoverDamaged(id:string,fingerprint:string,source:ModelPackSource){
    const {files,origin}=await loadPackSource(parsePackSource(source),this.git);
    const staged=await stagePack(this.users,files,origin);
    try{
      if(staged.review.meta.id!==id)throw new PackError('PACK_ID_MISMATCH','重新导入须使用相同的模型包 ID');
      const target=await this.damagedTarget(id,fingerprint);
      const folder=path.join(this.users,'.quarantine-'+randomUUID());
      fs.renameSync(target,folder);
      try{fs.renameSync(staged.folder,target);}
      catch(error){if(!exists(target))fs.renameSync(folder,target);throw error;}
      this.emitChange();
      return {pack:staged.review.meta,previousPath:folder};
    }catch(error){throw asPackError(error);}
    finally{if(exists(staged.folder))removeScratch(this.users,staged.folder);}
  }

  /** Validate all bytes before staging. No package code, subprocess or install script runs here. */
  async importModelPack(input: ModelPackSource): Promise<ModelPackMeta> {
    try {
      const { files, origin } = await loadPackSource(parsePackSource(input),this.git);
      const candidate=await stagePack(this.users,files,origin);
      const id=candidate.review.meta.id;
      try{
        noOverwrite(this.users,id);
        fs.renameSync(candidate.folder,path.join(this.users,id));
      }finally{if(exists(candidate.folder))removeScratch(this.users,candidate.folder);}
      this.emitChange();
      return {...candidate.review.meta,...capability(candidate.review.meta),isBuiltin:false,trust:'pending'};
    } catch (error) { throw asPackError(error); }
  }

  private async requireUnused(id:string){
      let refs: ResourceReference[] | undefined;
      try {
        refs = await this.options.registry.listResourceRefs?.('model_pack', id);
      } catch { /* refuse below */ }
      if (!Array.isArray(refs)) throw new PackError('PACK_REFERENCE_UNKNOWN', '未能核实模型包引用，已阻止删除', 409);
      if (refs.length) throw new PackError('PACK_IN_USE', '模型包仍被使用', 409, refs);
  }

  async deleteModelPack(packId: string): Promise<boolean> {
    const id = requirePackId(packId);
    if (builtins.has(id)) throw new PackError('PACK_BUILTIN', '不能覆盖或删除内置模型包', 409);
    try {
      const target = path.join(this.users, id);
      if (!exists(target)) return false;
      const initial = await this.reviewModelPack(id);
      await this.requireUnused(id);
      const current = this.snapshot(id);
      if (initial.installationId !== current.installationId || initial.sha256 !== current.sha256) {
        throw new PackError('PACK_CHANGED', '模型包已变化，未删除', 409);
      }
      const scratch = path.join(this.users, '.removed-' + randomUUID());
      ensureDirectory(this.users);
      if (path.dirname(fs.realpathSync.native(target)) !== fs.realpathSync.native(this.users)) rejectPath();
      fs.renameSync(target, scratch);
      try {
        revokePack(this.users, current);
      } catch (error) {
        if (!exists(target)) fs.renameSync(scratch, target);
        throw error;
      }
      removeScratch(this.users, scratch);
      this.emitChange();
      return true;
    } catch (error) { throw asPackError(error); }
  }

  async checkModelPackUpdates(): Promise<ModelPackUpdate[]> {
    const result: ModelPackUpdate[] = [];
    for (const pack of await this.listModelPacks()) {
      const source=this.inventory.source(pack.id);
      let latestRef:string|null=null,error:ModelPackUpdate['error'],commitUrl:string|undefined;
      if (source?.kind === 'git') {
        try {
          latestRef = revisionSchema.parse(await this.git.latestRef(source.label, source.ref));
          commitUrl=packCommitUrl(source.label,latestRef);
        }catch(ex){
          const result=ex instanceof PackError?ex:gitFailure();
          error={code:result.code,message:result.message};
        }
      }
      const currentRevision = source?.kind === 'git' ? source.revision : undefined;
      result.push({
        packId: pack.id, currentVersion: pack.version, latestRef,commitUrl,error,
        hasUpdate: latestRef !== null && latestRef !== currentRevision,
      });
    }
    return result;
  }
}
