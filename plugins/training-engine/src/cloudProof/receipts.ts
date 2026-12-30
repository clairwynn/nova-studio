import { randomUUID } from 'node:crypto';
import type { PluginSettingsStore, VerifiedModelInventory } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import { PackError } from '../packs/packSecurity.js';
import type { TrainingPackSnapshot } from '../packs/packStore.js';
import { inspectionFamily, resolveCloudLayout } from './inventory.js';
import type { CloudProofPorts } from './ports.js';
import { bytes, confirmation, family, filePath, proofLookup, rejected, sha } from './schema.js';
import type { CloudConfirmation } from './schema.js';

const component = z.object({
  filename:filePath.optional(), precision:z.string().max(32).optional(),
  architecture:z.literal('weights').optional(), bytes,
}).strict();
const receipt = z.object({
  schemaVersion:z.literal(1),
  request:confirmation, packSha256:sha, installationId:z.string().min(1).max(120),
  family, artifactSha256:sha, originSha256:sha,
  components:z.record(component),
}).strict();
type Receipt = z.infer<typeof receipt>;
type Lookup = z.infer<typeof proofLookup>;
type Packs = {resolveForTrainingSync(id:string):TrainingPackSnapshot};
type Settings = Pick<PluginSettingsStore,'get'|'set'>;

const key = (id: string) => 'model-cloud-proof-'+id;
const source = '已确认的云端模型来源';

function describe(id: string, row: Receipt) {
  const {request,artifactSha256,components} = row;
  return {evidence:{proofId:id,modelPackId:request.modelPackId,sha256:artifactSha256,
    variant:request.variant,derivative:request.derivative,source},components,sources:request.sources};
}

export class CloudModelProofs {
  private readonly volatile = new Map<string,Receipt>();

  constructor(private readonly packs:Packs, private readonly ports:CloudProofPorts,
    private readonly settings?:Settings) {}

  private put(id: string, row: Receipt | null) {
    if (this.settings) {
      this.settings.set(key(id),row,{secret:true});
    } else if (row) {
      if (this.volatile.size >= 128) this.volatile.delete(this.volatile.keys().next().value!);
      this.volatile.set(id,row);
    } else {
      this.volatile.delete(id);
    }
  }

  dispose() { this.volatile.clear(); }

  private entry(lookup: Lookup) {
    const value = this.settings ? this.settings.get<unknown>(key(lookup.proofId)) : this.volatile.get(lookup.proofId);
    const row = receipt.safeParse(value);
    return row.success && row.data.request.modelPackId === lookup.modelPackId ? row.data : null;
  }

  private current(lookup: Lookup) {
    const row = this.entry(lookup);
    if (!row) return null;
    const pack = this.packs.resolveForTrainingSync(lookup.modelPackId);
    if (row.packSha256 !== pack.sha256 || row.installationId !== pack.installationId ||
        row.family !== inspectionFamily(pack))
      rejected('MODEL_CLOUD_PACK_CHANGED','模型包的内容、安装或训练授权已变化',409);
    return {row,pack};
  }

  private async resolve(pack: TrainingPackSnapshot, request: CloudConfirmation, signal: AbortSignal,
    inspectHeaders: boolean) {
    try {
      return await resolveCloudLayout(this.ports,pack,request,signal,inspectHeaders);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof PackError) throw error;
      return rejected('MODEL_CLOUD_CATALOG','源站未返回可验证的模型目录、文件或头信息',422);
    }
  }

  async confirm(body: unknown, signal: AbortSignal) {
    const request = confirmation.parse(body);
    const pack = this.packs.resolveForTrainingSync(request.modelPackId);
    const inventory = await this.resolve(pack,request,signal,true);
    signal.throwIfAborted();
    const latest = this.packs.resolveForTrainingSync(request.modelPackId);
    if (latest.sha256 !== pack.sha256 || latest.installationId !== pack.installationId ||
        inspectionFamily(latest) !== inventory.family)
      rejected('MODEL_CLOUD_PACK_CHANGED','核验期间模型包的内容或安装已变化',409);
    const row = receipt.parse({
      schemaVersion:1,request,packSha256:pack.sha256,installationId:pack.installationId,
      family:inventory.family,artifactSha256:inventory.artifactSha256,originSha256:inventory.originSha256,
      components:inventory.components,
    });
    const proofId = randomUUID();
    this.put(proofId,row);
    return describe(proofId,row);
  }

  describe(lookup: Lookup) {
    const current = this.current(lookup);
    return current ? describe(lookup.proofId,current.row) : null;
  }

  async restore(body: unknown, signal: AbortSignal) {
    const lookup = proofLookup.parse(body);
    signal.throwIfAborted();
    try {
      const current = this.current(lookup);
      if (!current) return null;
      const row = await this.recheck(lookup,current.row,current.pack,signal);
      return describe(lookup.proofId,row.row);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof PackError)) throw error;
      const saved = this.entry(lookup);
      if (!saved) return null;
      // Preserve the user's picks for reconfirmation without restoring approval or stale observations.
      return {evidence:null,sources:saved.request.sources,issue:{code:error.code,message:error.message}};
    }
  }

  private async recheck(lookup: Lookup, row: Receipt, pack: TrainingPackSnapshot, signal: AbortSignal) {
    // Each file's approved hash and immutable revision identify the headers already read at issuance.
    const layout = await this.resolve(pack,row.request,signal,false);
    signal.throwIfAborted();
    const latest = this.current(lookup);
    if (!latest || latest.row.originSha256 !== row.originSha256)
      rejected('MODEL_CLOUD_REVOKED','云端模型证明已撤销，请重新选择来源',409);
    if (layout.originSha256 !== row.originSha256 || layout.artifactSha256 !== row.artifactSha256)
      rejected('MODEL_CLOUD_CHANGED','模型源文件、仓库版本或关联组件已变化',409);
    return {row:latest.row,layout};
  }

  revoke(body: unknown) {
    const lookup = proofLookup.parse(body);
    if (!this.entry(lookup)) return {revoked:false};
    this.put(lookup.proofId,null);
    return {revoked:true};
  }

  async inventory(lookup: Lookup, signal: AbortSignal): Promise<VerifiedModelInventory | null> {
    const current = this.current(lookup);
    if (!current) return null;
    const {row,layout} = await this.recheck(lookup,current.row,current.pack,signal);
    return {
      modelPackId:lookup.modelPackId,family:current.pack.meta.family,variant:row.request.variant,
      derivative:row.request.derivative,packSha256:row.packSha256,
      artifactSha256:layout.artifactSha256,roots:layout.roots,files:[],cloudFiles:layout.files,
    };
  }

  proof(lookup: Lookup, packSha256: string) {
    const current = this.current(lookup);
    if (!current) return null;
    const {row} = current;
    if (row.packSha256 !== packSha256)
      rejected('MODEL_CLOUD_PACK_CHANGED','当前模型包与云端证明不匹配',409);
    return {
      schemaVersion:1 as const,inspectionId:lookup.proofId,family:row.family,source,
      artifactSha256:row.artifactSha256,originSha256:row.originSha256,accepted:true as const,
      variant:row.request.variant,derivative:row.request.derivative,
    };
  }
}
