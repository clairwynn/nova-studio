import path from 'node:path';
import type {PluginSettingsStore,VerifiedModelInventory} from '@stelaxis/plugin-sdk';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { configTree, localPath } from '../config/fields.js';
import { PackError, PackIdSchema, BUILTIN_IDS } from '../packs/packSecurity.js';
import type { ModelPackStore } from '../packs/packStore.js';

const localAsset = localPath.refine((x) =>
  path.isAbsolute(x) && !/^[\\/]{2}/.test(x) && path.resolve(x) !== path.parse(path.resolve(x)).root);
const assets = z.record(z.enum(['repo', 'transformer', 'unet', 'vae', 'text_encoder', 'tokenizer',
  't5_tokenizer', 'text_conditioner', 'llm_adapter', 'scheduler']), localAsset)
  .refine((x) => [x.repo, x.transformer, x.unet].filter(Boolean).length === 1);
const input = configTree.pipe(z.object({ modelPackId: PackIdSchema, assets }).strict());
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const text = z.string().min(1).max(200);
const component=z.string().max(640).refine(p=>p.split('/').every(segment=>!!segment&&!segment.startsWith('.')&&
  !/[\x00-\x1f:*?"<>|\\]/.test(segment)),'模型相对路径无效');
const transfer=z.object({roots:z.record(component),files:z.array(z.object({
  localPath:localAsset,relative:component,sha256:sha,bytes:z.number().positive().int().safe(),
})).min(1).max(4096)});
const inspectResult = z.object({
  transfer:transfer.optional(),
  schema_version: z.literal(1), family: text, variant: text, artifact_kind: text,
  completeness: text, train_gate: text, compatibility_tier: text,
  missing_components: z.array(text), structural_constraints: z.array(text), reason_codes: z.array(text),
  can_train: z.boolean(), proves_training_pass: z.literal(false),
  artifactSha256: sha.optional(), confirmed: z.boolean().optional(),
  evidence: z.object({
    filename_used_for_decision: z.literal(false), layout_variant: text, layers: z.number().nullable(),
    weight_files: z.number(), indexed_shards: z.number(), tensor_count: z.number(), payload_bytes: z.number(),
  }),
});
const variant = z.enum(['raw','base','sft','fp16_healed','aesthetic','preview']);
const accept = configTree.pipe(z.object({
  inspectionId: z.string().uuid(), artifactSha256: sha, accepted: z.literal(true), variant,
  source: z.string().trim().min(3).max(360).regex(/^[^\r\n\0?#]+$/).refine(s => !/https?:\/\/[^/]*@/i.test(s)),
  derivative: z.enum(['original','finetune','merge']),
}).strict());

type Candidate = z.infer<typeof input> & { family: string; artifactSha256: string; packSha256: string };
type Confirmation = z.infer<typeof accept> & { family: string; schemaVersion: 1 };
type Result = z.infer<typeof inspectResult>;
type Inspector = (root: string, data: object, signal: AbortSignal) => Promise<Result>;

const program = String.raw`import json,sys
from pathlib import Path
root = Path(sys.argv[1])
sys.path.insert(0,str(root))
from stelaxis_train.model_packs.sources import resolve_source,inspect,transfer_plan
job=json.loads(sys.stdin.buffer.read(65537))
source=resolve_source(job["family"],job["assets"])
output=(transfer_plan(source,job["assets"],job["decision"]) if job.get("includeFiles")
        else inspect(source,job.get("decision")))
print(json.dumps(output,allow_nan=False,ensure_ascii=True))`;

function run(root: string, data: object, signal: AbortSignal, interpreter: string): Promise<Result> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new PackError('CANCELLED','已取消检查',409));
    const env = Object.fromEntries(['SystemRoot','SYSTEMROOT','Path','PATH','LOCALAPPDATA','TEMP','TMP']
      .flatMap((name) => process.env[name] ? [[name,process.env[name]!]] : []));
    const proc = spawn(interpreter, ['-I','-B','-S','-X','utf8','-c',program,path.join(root,'runtime')], {
      windowsHide: true, cwd: root, env, shell:false, stdio:['pipe','pipe','ignore'],
    });
    let payload = '';
    let stopped = false;
    const stop = () => { stopped = true; proc.kill(); };
    const deadline = setTimeout(stop, 45 * 60 * 1000);
    signal.addEventListener('abort', stop, { once:true });
    proc.once('error', reject);
    proc.stdout.on('data', (b: Buffer) => {
      if (payload.length + b.length > ('includeFiles' in data ? 8*1024**2 : 65536)) stop();
      else payload += b.toString('ascii');
    });
    proc.stdin.on('error', () => {});
    proc.stdin.end(JSON.stringify(data));
    proc.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      clearTimeout(deadline);
      if (stopped) return reject(new PackError('CANCELLED','检查已取消或超时',409));
      if (code === 0) {
        try { return resolve(inspectResult.parse(JSON.parse(payload))); } catch { /* invalid response */ }
      }
      reject(new PackError('MODEL_READ_ERROR','无法核实模型文件、来源或运行环境',422));
    });
  });
}

export const localInspection: Inspector = async (root, data, signal) => {
  try { return await run(root, data, signal, 'python'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return run(root, data, signal, 'python3');
  }
};

export class ModelReviews {
  private readonly inspected = new Map<string,Candidate>();
  private readonly approved = new Map<string,{ item:Candidate; decision:Confirmation }>();
  private readonly controller = new AbortController();
  constructor(private root:string,private packs:ModelPackStore,private inspector:Inspector=localInspection,
    private settings?:Pick<PluginSettingsStore,'get'|'set'>) {}

  private entry(id:string){
    this.controller.signal.throwIfAborted();
    const found=this.approved.get(id);
    if(found)return found;
    const stored=this.settings?.get<unknown>('model-proof-'+id);
    if(!stored||typeof stored!=='object')return null;
    const pair=z.object({
      item:z.object({modelPackId:PackIdSchema,assets,family:z.enum(BUILTIN_IDS),artifactSha256:sha,packSha256:sha}).strict(),
      decision:z.unknown(),
    }).safeParse(stored);
    if(!pair.success)return null;
    const {item}=pair.data,saved=pair.data.decision;
    if(!saved||typeof saved!=='object')return null;
    const {family,schemaVersion,...value}=saved as Record<string,unknown>;
    const result=accept.safeParse(value);
    if(!result.success||family!==item.family||schemaVersion!==1||result.data.artifactSha256!==item.artifactSha256)return null;
    const decision:Confirmation={...result.data,schemaVersion:1,family:item.family};
    return {item,decision};
  }

  describeProof(body:unknown) {
    const {proofId,modelPackId}=z.object({proofId:z.string().uuid(),modelPackId:PackIdSchema}).strict().parse(body);
    const row=this.entry(proofId);
    if(!row||row.item.modelPackId!==modelPackId ||
        this.packs.resolveForTrainingSync(modelPackId).sha256!==row.item.packSha256)return {evidence:null};
    const {variant,derivative,source}=row.decision;
    return {assets:row.item.assets,evidence:{proofId,modelPackId,sha256:row.item.artifactSha256,variant,derivative,source}};
  }

  dispose() {
    this.controller.abort();
    this.inspected.clear();
    this.approved.clear();
  }

  async inspect(body: unknown, signal: AbortSignal) {
    const request = input.parse(body);
    const pack = await this.packs.reviewModelPack(request.modelPackId);
    const family = z.enum(BUILTIN_IDS).parse(pack.meta.family);
    const combined = AbortSignal.any([signal,this.controller.signal]);
    const report = await this.inspector(this.root,{ assets:request.assets, family },combined);
    combined.throwIfAborted();
    const key = report.artifactSha256;
    if (!key || report.family !== family || report.completeness !== 'complete' ||
        report.train_gate !== 'require_manual_confirmation' ||
        report.reason_codes.includes('SUSPECTED_DMD_ALL_F32_REQUIRE_CONFIRMATION')) return { report, inspectionId:null };
    const inspectionId = randomUUID();
    if (this.inspected.size >= 64) this.inspected.delete(this.inspected.keys().next().value!);
    this.inspected.set(inspectionId, { ...request, family, artifactSha256:key, packSha256:pack.sha256 });
    return { report, inspectionId };
  }

  async confirm(body: unknown, signal: AbortSignal) {
    const value = accept.parse(body);
    const item = this.inspected.get(value.inspectionId);
    if (!item || item.artifactSha256 !== value.artifactSha256) throw new PackError('STALE_REVIEW','请重新检查模型',409);
    const combined = AbortSignal.any([signal,this.controller.signal]);
    const decision: Confirmation = { ...value, schemaVersion:1, family:item.family };
    const report = await this.inspector(this.root,{ assets:item.assets, family:item.family, decision },combined);
    combined.throwIfAborted();
    if (report.family !== item.family || report.variant !== value.variant || !report.confirmed ||
        report.artifactSha256 !== item.artifactSha256 || report.completeness !== 'complete' ||
        !['allow_auto','allow_with_warning'].includes(report.train_gate) ||
        this.packs.resolveForTrainingSync(item.modelPackId).sha256 !== item.packSha256 ||
        this.inspected.get(value.inspectionId) !== item) throw new PackError('UNCONFIRMED_MODEL','权重或版本证据不一致',409);
    const proofId = randomUUID();
    this.settings?.set('model-proof-'+proofId,{item,decision},{secret:true});
    this.inspected.delete(value.inspectionId);
    if (this.approved.size >= 128) this.approved.delete(this.approved.keys().next().value!);
    this.approved.set(proofId, {item,decision});
    return { proofId, report };
  }

  async inventory(id:string,modelPackId:string,signal:AbortSignal):Promise<VerifiedModelInventory>{
    const entry=this.entry(z.string().uuid().parse(id));
    if(!entry)throw new PackError('MODEL_REVIEW_REQUIRED','请重新核对权重来源',409);
    const pack=this.packs.resolveForTrainingSync(modelPackId);
    const decision=this.proof(id,modelPackId,pack.sha256);
    const combined=AbortSignal.any([signal,this.controller.signal]);
    const report=await this.inspector(this.root,{assets:entry.item.assets,family:decision.family,decision,includeFiles:true},combined);
    combined.throwIfAborted();
    if(!report.transfer||report.artifactSha256!==decision.artifactSha256||report.family!==decision.family||
      !report.confirmed||report.variant!==decision.variant||!['allow_auto','allow_with_warning'].includes(report.train_gate)||
      this.packs.resolveForTrainingSync(modelPackId).sha256!==pack.sha256)
      throw new PackError('MODEL_CHANGED','底模、配套文件或模型包已变化',409);
    const list=transfer.parse(report.transfer);
    if(new Set(list.files.map(f=>f.relative.toLowerCase())).size!==list.files.length)
      throw new PackError('MODEL_COLLISION','模型文件路径存在冲突',409);
    return {...list,modelPackId,family:decision.family,variant:decision.variant,derivative:decision.derivative,
      artifactSha256:decision.artifactSha256,packSha256:pack.sha256};
  }

  proof(id: unknown, modelPackId: string, digest: string) {
    const entry = this.entry(z.string().uuid().parse(id));
    if (!entry || entry.item.modelPackId !== modelPackId || entry.item.packSha256 !== digest) {
      throw new PackError('MODEL_REVIEW_REQUIRED','模型或适配器已变化，请重新检查',409);
    }
    return { ...entry.decision };
  }
}
