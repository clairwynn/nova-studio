import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  CapabilityRegistry, ModelPackMeta, ModelPackSource, ModelPackUpdate, ResourceReference,
  ScopedEventBus, TrainingEngineV3Extensions,
} from '@stelaxis/plugin-sdk';
import { ensureDirectory, readPackDirectory, readPlainFile, removeScratch, verifyPackFiles, writeCheckedFiles } from './packFiles.js';
import {
  confirmPack, describePack, revokePack, writeReceipt, type ImportedSource, type ModelPackReview, type PackConfirmation,
} from './packIdentity.js';
import { createPublicGitAdapter, gitFailure, revisionSchema, type GitArchiveAdapter } from './packGit.js';
import { BUILTIN_IDS, PackError, PackIdSchema, parsePackSource, rejectPath, requirePackId } from './packSecurity.js';
import { readPackZip } from './packZip.js';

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

  constructor(private readonly options: ModelPackStoreOptions) {
    this.builtin = path.resolve(options.builtinDir);
    this.users = path.resolve(options.userDir);
    const dirs = [this.builtin, this.users].map((dir) => same(dir + path.sep));
    if (dirs[0]!.startsWith(dirs[1]!) || dirs[1]!.startsWith(dirs[0]!)) rejectPath();
    this.git = options.git ?? createPublicGitAdapter();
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
      const checked = verifyPackFiles(readPackDirectory(directory, !builtin));
      if (checked.meta.id !== id || (builtin && checked.meta.family !== id)) {
        throw new PackError('PACK_ID_MISMATCH', '模型包目录标识与清单不一致');
      }
      const review = describePack(this.users, directory, checked, builtin);
      return { ...review, contents: checked.contents, directory };
    } catch (error) { throw asPackError(error); }
  }

  async reviewModelPack(packId: string): Promise<ModelPackReview> {
    const { directory: _root, contents: _data, ...review } = this.snapshot(packId);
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
    if (!pack.approved) throw new PackError('PACK_CONFIRMATION_REQUIRED', '使用外部适配器前需确认来源和文件摘要', 409);
    return pack;
  }

  async resolveForTraining(packId: string): Promise<ModelPackReview & { directory: string }> {
    const { contents: _data, ...resolved } = this.resolveForTrainingSync(packId);
    return resolved;
  }

  async listModelPacks(): Promise<ModelPackMeta[]> {
    const packs: ModelPackMeta[] = [];
    for (const root of [this.builtin, this.users]) {
      if (!exists(root)) continue;
      ensureDirectory(root);
      for (const item of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const id = item.name;
        if (!item.isDirectory() || item.isSymbolicLink() || !PackIdSchema.safeParse(id).success ||
            builtins.has(id) !== (root === this.builtin)) continue;
        try {
          packs.push(this.snapshot(id).meta);
        } catch (error) {
          // A damaged third-party pack must not make the built-ins unavailable.
          if (root === this.builtin || !(error instanceof PackError)) throw error;
        }
      }
    }
    return packs;
  }

  private async load(source: ModelPackSource): Promise<{ files: Map<string, Buffer>; origin: ImportedSource }> {
    if (source.kind !== 'git') {
      const label = path.basename(source.pathOrUrl);
      const origin = { kind: source.kind, label };
      if (source.kind === 'local_dir') return { files: readPackDirectory(source.pathOrUrl), origin };
      ensureDirectory(path.dirname(source.pathOrUrl));
      return { files: readPackZip(readPlainFile(source.pathOrUrl)), origin };
    }
    try {
      const result = await this.git.readArchive(source.pathOrUrl, source.ref);
      const revision = revisionSchema.parse(result.revision);
      if (revisionSchema.safeParse(source.ref).success && source.ref!.toLowerCase() !== revision) throw gitFailure();
      return {
        files: readPackZip(result.archive),
        origin: { kind: 'git', label: source.pathOrUrl, ...(source.ref ? { ref: source.ref } : {}), revision },
      };
    } catch (error) {
      if (error instanceof PackError) throw error;
      throw gitFailure();
    }
  }

  /** Validate all bytes before staging. No package code, subprocess or install script runs here. */
  async importModelPack(input: ModelPackSource): Promise<ModelPackMeta> {
    try {
      const { files, origin } = await this.load(parsePackSource(input));
      const checked = verifyPackFiles(files);
      const id = checked.meta.id;
      ensureDirectory(this.users, true);
      noOverwrite(this.users, id);
      const stage = fs.mkdtempSync(path.join(this.users, '.pending-'));
      try {
        writeCheckedFiles(stage, files);
        writeReceipt(stage, checked.files, origin);
        const saved = verifyPackFiles(readPackDirectory(stage, true));
        const persisted = describePack(this.users, stage, saved, false);
        if (saved.meta.id !== id || persisted.approved) rejectPath();
        noOverwrite(this.users, id);
        fs.renameSync(stage, path.join(this.users, id));
      } finally {
        if (exists(stage)) removeScratch(this.users, stage);
      }
      this.emitChange();
      return { ...checked.meta, isBuiltin: false };
    } catch (error) { throw asPackError(error); }
  }

  async deleteModelPack(packId: string): Promise<boolean> {
    const id = requirePackId(packId);
    if (builtins.has(id)) throw new PackError('PACK_BUILTIN', '不能覆盖或删除内置模型包', 409);
    try {
      const target = path.join(this.users, id);
      if (!exists(target)) return false;
      const initial = await this.reviewModelPack(id);
      let refs: ResourceReference[] | undefined;
      try {
        refs = await this.options.registry.listResourceRefs?.('model_pack', id);
      } catch { /* refuse below */ }
      if (!Array.isArray(refs)) throw new PackError('PACK_REFERENCE_UNKNOWN', '未能核实模型包引用，已阻止删除', 409);
      if (refs.length) throw new PackError('PACK_IN_USE', '模型包仍被使用', 409, refs);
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
      const { source } = await this.reviewModelPack(pack.id);
      let latestRef: string | null = null;
      if (source.kind === 'git') {
        try {
          latestRef = revisionSchema.parse(await this.git.latestRef(source.label, source.ref));
        } catch { /* Unknown remote state is not an update and never changes the installed code. */ }
      }
      result.push({
        packId: pack.id, currentVersion: pack.version, latestRef,
        hasUpdate: latestRef !== null && latestRef !== source.revision,
      });
    }
    return result;
  }
}
