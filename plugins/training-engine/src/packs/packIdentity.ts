import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { ModelPackMeta } from '@stelaxis/plugin-sdk';
import { configTree } from '../config/fields.js';
import { parseRawConfig } from '../config/rawCodec.js';
import { ensureDirectory, readPlainFile, type CheckedFiles, type PackFile } from './packFiles.js';
import { revisionSchema } from './packGit.js';
import { checkedText, ORIGIN, PackError, PackIdSchema, sha256, verifiedGitUrl, verifyGitRef } from './packSecurity.js';

const sourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('git'), label: z.string().transform(verifiedGitUrl),
    ref: z.string().refine(verifyGitRef).optional(), revision: revisionSchema }).strict(),
  ...(['zip', 'local_dir'] as const).map((kind) =>
    z.object({ kind: z.literal(kind), label: z.string().min(1).max(512).regex(/^[^/\\\u0000-\u001f\u007f]+$/u) }).strict()),
]);
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const receiptSchema = configTree.pipe(z.object({
  installationId: z.string().uuid(), source: sourceSchema, sha256: digestSchema, inventoryStamp:digestSchema.optional(),
}).strict());
const approvalSchema = z.object({
  packId: PackIdSchema, installationId: z.string().uuid(), sha256: digestSchema, accepted: z.literal(true),
}).strict();

export type PackConfirmation = z.infer<typeof approvalSchema>;
export type ImportedSource = z.infer<typeof sourceSchema>;
export interface PackProvenance {
  kind: 'local_dir' | 'zip' | 'git' | 'builtin';
  label: string;
  ref?: string;
  revision?: string;
}

export interface ModelPackReview {
  meta: ModelPackMeta;
  source: PackProvenance;
  sha256: string;
  installationId: string;
  files: PackFile[];
  approved: boolean;
}

function provenanceDigest(files: PackFile[], source: PackProvenance): string {
  // Explicit field order. Paths, raw byte lengths and SHA-256 values bind every file and its spelling.
  return sha256(JSON.stringify([
    source.kind, source.label, source.ref ?? null, source.revision ?? null,
    files.map((file) => [file.path, file.size, file.sha256]),
  ]));
}

export function writeReceipt(directory: string, files: PackFile[], source: ImportedSource,inventoryStamp?:string): void {
  const record = receiptSchema.parse({ installationId: randomUUID(), source, sha256: provenanceDigest(files, source),inventoryStamp });
  fs.writeFileSync(path.join(directory, ORIGIN), JSON.stringify(record), { mode: 0o600, flag: 'wx' });
}

export function readInstalledReceipt(directory:string){
  try{
    const raw=checkedText(readPlainFile(path.join(directory,ORIGIN),16*1024));
    return receiptSchema.parse(parseRawConfig(raw,'json'));
  }catch{throw new PackError('PACK_INTEGRITY','模型包来源记录无法核实，需要重新导入',409);}
}
export function verifiedPackReceipt(directory:string,files:PackFile[]){
  const receipt=readInstalledReceipt(directory);
  if(receipt.sha256!==provenanceDigest(files,receipt.source))
    throw new PackError('PACK_INTEGRITY','模型包来源或文件摘要已变化，需要重新导入',409);
  return receipt;
}

function approvalPath(root: string, installationId: string, create: boolean): string | null {
  const dir = path.join(root, '.approvals');
  if (!create && !fs.lstatSync(dir, { throwIfNoEntry: false })) return null;
  ensureDirectory(dir, create);
  return path.join(dir, installationId + '.json');
}

export function describePack(root: string, directory: string, data: CheckedFiles, builtin: boolean): ModelPackReview {
  const meta = { ...data.meta, isBuiltin: builtin };
  const files = data.files;
  if (builtin) {
    const source: PackProvenance = { kind: 'builtin', label: meta.id };
    return { meta, files, source, installationId: 'builtin:' + meta.id, sha256: provenanceDigest(files, source), approved: true };
  }
  const receipt = verifiedPackReceipt(directory, files);
  const {source,installationId,sha256}=receipt;
  return {meta,files,source,installationId,sha256,approved:receiptIsApproved(root,meta.id,receipt)};
}

export function receiptIsApproved(root:string,id:string,receipt:Pick<ModelPackReview,'installationId'|'sha256'>):boolean {
  try {
    const filename=approvalPath(root,receipt.installationId,false);
    if(!filename)return false;
    const raw=checkedText(readPlainFile(filename,4096));
    const choice=approvalSchema.parse(parseRawConfig(raw,'json'));
    return choice.packId===id&&choice.installationId===receipt.installationId&&choice.sha256===receipt.sha256;
  }catch{return false;}
}

export function confirmPack(root: string, details: ModelPackReview, input: PackConfirmation): void {
  const checked = approvalSchema.safeParse(input);
  if (!checked.success || details.meta.isBuiltin || input.installationId !== details.installationId ||
      input.packId !== details.meta.id || input.sha256 !== details.sha256) {
    throw new PackError('PACK_CONSENT_MISMATCH', '需要确认当前模型包的来源和文件摘要', 409);
  }
  if (!details.approved) {
    const filename = approvalPath(root, input.installationId, true)!;
    fs.writeFileSync(filename, JSON.stringify(checked.data), { flag: 'wx', mode: 0o600 });
  }
}

export function revokePack(root: string, receipt: ModelPackReview): void {
  if (!receipt.approved) return;
  const filename = approvalPath(root, receipt.installationId, false);
  if (filename && fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(filename);
}
