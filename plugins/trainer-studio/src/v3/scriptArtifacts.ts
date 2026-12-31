import fs, {type FileHandle} from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ScriptArtifactExtensionsSchema, type RunRecord, type TrainTelemetryEventV3 } from '@stelaxis/plugin-sdk';
import { classifyArtifactPath, DELIVERABLE_WEIGHT_EXTS, inspectPytorchZip, validateSafetensorsFile } from '../artifactPolicy.js';
import { isSmokeArtifactPath, sanitizeDeliveryRelPath } from '../deliveryArtifactPaths.js';

const receipt = z.object({
  path:z.string().min(1).max(2048),bytes:z.number().int().safe().positive(),sha256:z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();
type Receipt = z.infer<typeof receipt>;
export type ScriptWeights = ReadonlyMap<string, Receipt>;
const list = z.array(receipt).max(1024);
const declared = z.object({
  mode:z.literal('script'),scriptMode:z.object({artifactExtensions:ScriptArtifactExtensionsSchema.default([]),
    templateId:z.string().optional()}),
});
const ext = (name:string) => path.posix.extname(name).toLowerCase();
function recorded(run: RunRecord) {
  const metrics = run.metrics as RunRecord['metrics'] & {scriptWeightReceipts?:unknown};
  return list.parse(metrics.scriptWeightReceipts ?? []);
}

// Persist only host-checked file receipts. A later save to the same path supersedes the old bytes.
export function rememberScriptWeight(run: RunRecord, event: TrainTelemetryEventV3){
  const file = event.checkpointPath;
  if (!file || DELIVERABLE_WEIGHT_EXTS.has(ext(file))) return;
  const next = receipt.parse({path:file,sha256:event.checkpointSha256,bytes:event.checkpointBytes});
  return list.parse([...recorded(run).filter(row => row.path !== file),next]);
}

function checkedWeights(run: RunRecord, remoteOutputDir: string): ScriptWeights {
  const weights = new Map<string,Receipt>();
  if (run.legacyReadOnly || run.engineId!=='stelaxis.training-engine' || run.config.mode!=='script') return weights;
  if((run.metrics as RunRecord['metrics'] & {scriptWeightReceiptError?:unknown}).scriptWeightReceiptError){
    throw new Error('脚本权重回执不完整，已保留原会话');
  }
  const rows = recorded(run);
  if (!rows.length) return weights;
  const config = declared.safeParse((run.config.extraConfig as Record<string,unknown>|undefined)?.stelaxisV3);
  if (!config.success || config.data.scriptMode.templateId==='python-debug-sim' || !run.remoteRunDir ||
      remoteOutputDir!==run.remoteRunDir+'/output') throw new Error('脚本产物与当前训练任务不匹配');
  const allowed = new Set(config.data.scriptMode.artifactExtensions);
  for (const row of rows) {
    if (!row.path.startsWith(remoteOutputDir+'/')) throw new Error('脚本权重不属于本次训练目录');
    const file = row.path.slice(remoteOutputDir.length+1), suffix = ext(file);
    if (!allowed.has(suffix) || DELIVERABLE_WEIGHT_EXTS.has(suffix)) throw new Error('脚本产物缺少已确认的附加权重后缀');
    const stem = file.slice(0,-suffix.length);
    if (sanitizeDeliveryRelPath(file)!==file || isSmokeArtifactPath(file) || !classifyArtifactPath(stem+'.safetensors').ok ||
        file.split('/').some(part=>!/^[\p{L}\p{N}_. ()-]+$/u.test(part)||/[. ]$/u.test(part)||
          /^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part)) || weights.has(file)) {
      throw new Error('脚本权重路径无效、重复或属于训练状态');
    }
    weights.set(file,row);
  }
  return weights;
}

export function scriptWeightsFor(run: RunRecord, remoteOutputDir: string): ScriptWeights|Error {
  try {return checkedWeights(run,remoteOutputDir);}
  catch(error){return new Error(error instanceof Error && !(error instanceof z.ZodError)
    ? error.message : '脚本交付回执格式无效');}
}

export function scriptWeightPattern(weights?:ScriptWeights) {
  if(!weights?.size)return '';
  const suffixes=ScriptArtifactExtensionsSchema.parse([...new Set([...weights.keys()].map(ext))]);
  return suffixes.map(suffix=>'*'+suffix).join('|');
}

export function matchesScriptWeight(weights: ScriptWeights | undefined, file:string, bytes:number, sha256:string){
  const item=weights?.get(file);
  return !!item && item.bytes===bytes && item.sha256===sha256;
}

// Skip large tensor payloads by position. The remote ONNX checker validates the graph semantics.
async function onnxEnvelope(handle:FileHandle,size:number){
  const page=Buffer.alloc(16384);
  let pageStart=-page.length, valid=0, remaining=250000;
  async function* fields(start:number,end:number) {
    let at=start;
    const integer=async()=>{
      let result=0;
      for(let i=0;i<10&&at<end;i++){
        if(at<pageStart||at>=pageStart+valid){
          pageStart=at;valid=(await handle.read(page,0,page.length,at)).bytesRead;
          if(!valid)break;
        }
        const b=page[at-pageStart]!;
        at++;
        result+=(b&127)*2**(i*7);
        if(!(b&128))return result;
      }
      throw new Error('ONNX 字段长度无效');
    };
    while(at<end){
      if(--remaining<0)throw new Error('ONNX 结构超出核验范围');
      const tag=await integer(), key=Math.floor(tag/8), wire=tag%8;
      if(!Number.isSafeInteger(key)||!key)throw new Error('ONNX 字段无效');
      const value=wire===0||wire===2?await integer():0;
      const length=wire===0?0:wire===1?8:wire===5?4:wire===2?value:-1;
      if(!Number.isSafeInteger(length)||length<0||at+length>end)throw new Error('ONNX 内容不完整');
      yield {key,wire,value,offset:at,length};
      at+=length;
    }
  }
  let version=false,graph=false,weights=false;
  for await(const field of fields(0,size)){
    if(field.key===1&&field.wire===0&&field.value>0)version=true;
    if(field.key!==7||field.wire!==2)continue;
    if(graph)return false;
    graph=true;
    for await(const node of fields(field.offset,field.offset+field.length)){
      if(node.key!==5||node.wire!==2)continue;
      let dims=false,type=false,data=false;
      for await(const t of fields(node.offset,node.offset+node.length)){
        if(t.key===13||t.key===14&&t.value!==0)return false;
        if(t.key===1&&(t.value>0||t.length>0))dims=true;
        if(t.key===2&&t.wire===0&&t.value>0)type=true;
        if([4,5,7,9,10,11].includes(t.key)&&(t.length>0||t.wire===0))data=true;
      }
      if(dims&&type&&data)weights=true;
    }
  }
  return version&&graph&&weights;
}

// The runner already parsed each container (ONNX checker, GGUF directory, safetensors or weights_only).
// Independently check the local envelope after validating the complete hash and byte count.
export async function checkScriptWeight(file:string, rel:string, bytes:number) {
  const suffix=ext(rel);
  const handle=await fs.open(file,'r');
  const head=Buffer.alloc(32);
  try {
    const stat=await handle.stat();
    if (stat.nlink!==1 || !stat.isFile() || stat.size!==bytes) return false;
    const read=await handle.read(head,0,head.length,0);
    if (suffix==='.gguf') {
      const count=head.readBigUInt64LE(8);
      return read.bytesRead===32 && head.toString('ascii',0,4)==='GGUF' && [2,3].includes(head.readUInt32LE(4)) &&
        count>0n && count<=250000n && head.readBigUInt64LE(16)<=250000n && BigInt(bytes)>24n+count*33n;
    }
    if (suffix==='.onnx') return await onnxEnvelope(handle,bytes).catch(()=>false);
  } finally {await handle.close();}
  if (head.readUInt32LE(0)===0x04034b50) return (await inspectPytorchZip(file)).status==='ok';
  return (await validateSafetensorsFile(file)).ok;
}
