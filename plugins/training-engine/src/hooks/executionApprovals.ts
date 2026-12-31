import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { StelaxisTrainConfig } from '../config/schema.js';

export const approvalDigest = z.string().regex(/^[a-f0-9]{64}$/);
const scopeSchema = z.enum(['engine', 'script']);
export type ApprovalScope = z.infer<typeof scopeSchema>;

export interface ExecutionReview {
  sha256: string;
  stages: string[];
  required: boolean;
}

const approvalRow = z.object({
  sha256: approvalDigest,
  scope: scopeSchema,
  name: z.string(),
  createdAt: z.string(),
});
export type ApprovalInfo = z.infer<typeof approvalRow>;

export function executionReview(config: StelaxisTrainConfig): ExecutionReview {
  const stages: string[] = config.hooks.map(hook => hook.stage);
  const payload = config.mode === 'script'
    ? {
      templateId: config.scriptMode.templateId,
      installScript: config.scriptMode.installScript, launchCommand: config.scriptMode.launchCommand,
      env: Object.entries(config.scriptMode.env).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
      configFile: config.scriptMode.configFile, extraArgs: config.extraArgs,
      artifactExtensions: config.scriptMode.artifactExtensions?.length
        ? [...config.scriptMode.artifactExtensions].sort() : undefined,
    }
    : {
      postExportCommand: config.saving.postExportCommand,
      customOptimizerClass: config.optimizer.type.includes('.') ? config.optimizer.type : '',
    };
  if (config.mode === 'script') {
    if (config.scriptMode.installScript.trim()) stages.push('script.install');
    stages.push('script.launch');
  } else {
    if (config.saving.postExportCommand) stages.push('post_export');
    if (config.optimizer.type.includes('.')) stages.push('optimizer.class');
  }
  const extensions = config.mode === 'script' ? config.scriptMode as {
    auxiliaryConfigFiles?: unknown;
  } : {};
  const hooks = config.hooks.map(hook => ({
    ...hook, ...(Object.hasOwn(hook, 'postTrainOn') ? {
      postTrainOn: (hook as {postTrainOn?: string[]}).postTrainOn?.slice().sort(),
    } : {}),
  }));
  const sha256 = createHash('sha256').update(JSON.stringify({
    version: 1, scope: config.mode, hooks, payload, auxiliaryConfigFiles: extensions.auxiliaryConfigFiles,
  })).digest('hex');
  return {sha256, stages, required: stages.length > 0};
}

function openStore(dataDir: string): DatabaseSync {
  const dir = path.resolve(dataDir);
  fs.mkdirSync(dir, {recursive:true, mode:0o700});
  if (fs.realpathSync.native(dir) !== dir || fs.lstatSync(dir).isSymbolicLink()) {
    throw new Error('执行授权目录不可为链接');
  }
  const file = path.join(dir, 'execution-approvals.sqlite');
  if (!fs.existsSync(file)) {
    try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('执行授权存储位置无效');
  const {DatabaseSync: Database} = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new Database(file, {allowExtension:false});
  try {
    db.exec('PRAGMA busy_timeout=1500');
    db.exec(`CREATE TABLE IF NOT EXISTS approvals (
      sha256 TEXT PRIMARY KEY, scope TEXT NOT NULL, name TEXT NOT NULL, createdAt TEXT NOT NULL
    ) STRICT`);
    return db;
  } catch (error) { db.close(); throw error; }
}

/** Plugin instances pass their private data directory. Pathless callers keep an isolated in-memory store. */
export class ExecutionApprovals {
  private readonly rows = new Map<string, ApprovalInfo>();
  private readonly db?: DatabaseSync;
  private closed = false;

  constructor(dataDir?: string) { this.db = dataDir ? openStore(dataDir) : undefined; }

  confirm(config: StelaxisTrainConfig, digest: string): ExecutionReview {
    this.ensureOpen();
    const review = executionReview(config);
    if (review.sha256 !== digest || !review.required) throw new Error('执行内容已变更或无需确认');
    const scope = config.mode;
    const name = scope === 'script' ? '自定义训练脚本' : '训练钩子或扩展组件';
    const createdAt = new Date().toISOString();
    if (this.db) {
      this.db.prepare('INSERT INTO approvals(sha256,scope,name,createdAt) VALUES (?,?,?,?) ON CONFLICT DO NOTHING')
        .run(digest, scope, name, createdAt);
    } else if (!this.rows.has(digest)) this.rows.set(digest, {sha256:digest, scope, name, createdAt});
    return review;
  }

  check(config: StelaxisTrainConfig): void {
    this.ensureOpen();
    const review = executionReview(config);
    const accepted = this.db
      ? this.db.prepare('SELECT sha256 FROM approvals WHERE sha256=? AND scope=?').get(review.sha256, config.mode) !== undefined
      : this.rows.has(review.sha256);
    if (review.required && !accepted) throw new Error('此配置包含尚未确认的可执行内容');
  }

  list(): ApprovalInfo[] {
    this.ensureOpen();
    if (this.db) return this.db.prepare('SELECT sha256,scope,name,createdAt FROM approvals ORDER BY createdAt DESC,sha256').all()
      .map(row => approvalRow.parse(row));
    return [...this.rows.values()].sort((a,b) => b.createdAt.localeCompare(a.createdAt) || a.sha256.localeCompare(b.sha256))
      .map(row => ({...row}));
  }

  revoke(value: string): boolean {
    this.ensureOpen();
    const digest = approvalDigest.parse(value);
    return this.db ? Number(this.db.prepare('DELETE FROM approvals WHERE sha256=?').run(digest).changes) === 1
      : this.rows.delete(digest);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db?.close();
    this.rows.clear();
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error('执行授权存储已关闭');
  }
}
