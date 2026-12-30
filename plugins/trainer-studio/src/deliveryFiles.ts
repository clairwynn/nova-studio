import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { classifyArtifactFile, computeFileSha256 } from './artifactPolicy.js';
import { isSmokeArtifactPath, sanitizeDeliveryRelPath, type ExcludedWeightFingerprint } from './deliveryChunked.js';
import type { RunManifestArtifactEntry } from './manifestRedaction.js';

const normCmp = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const lstatOrNull = async (p: string): Promise<fs.Stats | null> => { try { return await fs.promises.lstat(p); } catch { return null; } };
export const rmSafe = (p: string): void => { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ } };
const rmSafeAsync = async (p: string): Promise<void> => { try { await fs.promises.rm(p, { recursive: true, force: true }); } catch { /* ignore */ } };
export const realOrRes = (p: string): string => { const r = path.resolve(p); try { return fs.realpathSync(r); } catch { return r; } };
const realOrResAsync = async (p: string): Promise<string> => { const r = path.resolve(p); try { return await fs.promises.realpath(r); } catch { return r; } };
const isWithin = (parent: string, child: string): boolean => { const rel = path.relative(normCmp(parent), normCmp(child)); return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel); };
export const pathsOverlap = (a: string, b: string): boolean => { const [ra, rb] = [realOrRes(a), realOrRes(b)]; return normCmp(ra) === normCmp(rb) || isWithin(ra, rb) || isWithin(rb, ra); };
const pathsOverlapAsync = async (a: string, b: string): Promise<boolean> => { const [ra, rb] = await Promise.all([realOrResAsync(a), realOrResAsync(b)]); return normCmp(ra) === normCmp(rb) || isWithin(ra, rb) || isWithin(rb, ra); };

export async function snapshotPreExistingWeights(localOutputDir: string): Promise<ExcludedWeightFingerprint[]> {
  const stRoot = await lstatOrNull(localOutputDir);
  if (!stRoot || stRoot.isSymbolicLink() || !stRoot.isDirectory()) return [];
  const rootReal = await realOrResAsync(localOutputDir), out: ExcludedWeightFingerprint[] = [];
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > 12) return;
    let ents: fs.Dirent[]; try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (ent.name === 'checkpoints' || ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name), rel = prefix ? `${prefix}/${ent.name}` : ent.name, st = await lstatOrNull(full);
      if (!st || st.isSymbolicLink() || !isWithin(rootReal, await realOrResAsync(full))) continue;
      if (st.isDirectory()) await walk(full, rel, depth + 1);
      else if (st.isFile() && st.size > 0 && (await classifyArtifactFile(rel, { fullPath: full })).ok) { try { out.push({ relPath: rel, size: st.size, sha256: (await computeFileSha256(full)).toLowerCase() }); } catch { /* ignore */ } }
    }
  };
  await walk(localOutputDir, '', 0);
  return out;
}
type CheckpointEntry =
  | { name: string; filePath: string; kind: 'directory'; children: Map<string, CheckpointEntry> }
  | { name: string; filePath: string; kind: 'file'; size: number };

const checkpointNameKey = (name: string): string => name.normalize('NFC').toLowerCase();

async function readCheckpointEntry(parent: string, name: string): Promise<CheckpointEntry> {
  const filePath = path.join(parent, name);
  const stat = await fs.promises.lstat(filePath);
  if (stat.isSymbolicLink()) throw new Error('检查点路径存在链接，无法安全交付：' + filePath);
  if (stat.isFile() && stat.nlink === 1) {
    return { name, filePath, kind: 'file', size: stat.size };
  }
  if (!stat.isDirectory()) throw new Error('检查点路径不是独立常规文件或目录：' + filePath);

  const children = new Map<string, CheckpointEntry>();
  for (const child of await fs.promises.readdir(filePath)) {
    const key = checkpointNameKey(child);
    if (children.has(key)) throw new Error('检查点目录内有大小写等价的路径：' + path.join(filePath, child));
    children.set(key, await readCheckpointEntry(filePath, child));
  }
  return { name, filePath, kind: 'directory', children };
}

async function readCheckpointDirectory(root: string): Promise<CheckpointEntry | undefined> {
  const names = (await fs.promises.readdir(root)).filter((name) => checkpointNameKey(name) === 'checkpoints');
  if (names.length > 1) throw new Error('交付目录内有大小写等价的检查点目录：' + root);
  const name = names[0];
  if (!name) return undefined;
  const entry = await readCheckpointEntry(root, name);
  if (entry.kind !== 'directory') throw new Error('检查点路径不是目录：' + entry.filePath);
  return entry;
}

async function preserveCheckpointEntry(old: CheckpointEntry, parent: string, staged?: CheckpointEntry): Promise<void> {
  const target = path.join(parent, old.name);
  if (staged && (staged.name !== old.name || staged.kind !== old.kind)) {
    throw new Error('已有检查点与本次产物路径冲突：' + old.filePath + ' / ' + staged.filePath);
  }
  if (old.kind === 'directory') {
    if (!staged) await fs.promises.mkdir(target);
    const stagedChildren = staged?.kind === 'directory' ? staged.children : undefined;
    for (const [key, child] of old.children) await preserveCheckpointEntry(child, target, stagedChildren?.get(key));
    return;
  }

  const originalSha256 = await computeFileSha256(old.filePath);
  if (staged?.kind === 'file') {
    if (staged.size !== old.size || await computeFileSha256(staged.filePath) !== originalSha256) {
      throw new Error('同名检查点的内容与本次产物不同：' + old.filePath);
    }
    return;
  }
  // Copies live only in staging until the directory swap, so a copy failure leaves the original intact.
  await fs.promises.copyFile(old.filePath, target, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
  const copied = await fs.promises.lstat(target);
  if (!copied.isFile() || copied.nlink !== 1 || copied.size !== old.size || await computeFileSha256(target) !== originalSha256) {
    throw new Error('已有检查点的暂存副本校验失败：' + old.filePath);
  }
}

export async function commitStagingAtomically(stagingDir: string, localOutputDir: string): Promise<void> {
  const stage = path.resolve(stagingDir), dst = path.resolve(localOutputDir), parent = path.dirname(dst);
  const stageStat = await fs.promises.lstat(stage);
  if (!stageStat.isDirectory() || stageStat.isSymbolicLink() || await pathsOverlapAsync(stage, dst)) {
    throw new Error('暂存目录与正式产物目录无法安全交换');
  }
  await fs.promises.mkdir(parent, { recursive: true });
  const swapId = crypto.createHash('sha256').update(normCmp(path.basename(dst))).digest('hex').slice(0, 24);
  const swap = path.join(parent, '.stelaxis-delivery-swap-' + swapId);
  const backup = path.join(swap, 'original');
  const restore = '确认没有交付在执行后，将备份 ' + backup + ' 原样移回 ' + dst + '，移除空交换目录 ' + swap + ' 后再重试';
  try { await fs.promises.mkdir(swap); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const swapStat = await fs.promises.lstat(swap);
    if (!swapStat.isDirectory() || swapStat.isSymbolicLink()) {
      throw new Error('交付交换位置不是受控常规目录：' + swap, { cause: error });
    }
    const backupStat = await lstatOrNull(backup);
    if (backupStat && (!backupStat.isDirectory() || backupStat.isSymbolicLink())) {
      throw new Error('交付交换中的备份位置不是受控常规目录：' + backup, { cause: error });
    }
    const hint = backupStat ? restore : '确认没有交付在执行且交换目录为空后，移除 ' + swap + ' 再重试';
    throw new Error('已有未关闭的交付交换。' + hint, { cause: error });
  }

  let retainBackup = false;
  try {
    const oldStat = await lstatOrNull(dst);
    if (oldStat && (!oldStat.isDirectory() || oldStat.isSymbolicLink())) throw new Error('正式产物路径不是常规目录：' + dst);
    const stagedCheckpoints = await readCheckpointDirectory(stage);
    const oldCheckpoints = oldStat ? await readCheckpointDirectory(dst) : undefined;
    if (oldCheckpoints) await preserveCheckpointEntry(oldCheckpoints, stage, stagedCheckpoints);

    if (oldStat) {
      await fs.promises.rename(dst, backup);
      retainBackup = true;
    }
    try {
      if (await lstatOrNull(dst)) throw new Error('交换期间正式产物目录被其他进程占用：' + dst);
      await fs.promises.rename(stage, dst);
      retainBackup = false;
    } catch (error) {
      if (retainBackup) {
        try {
          if (await lstatOrNull(dst)) throw new Error('原目录恢复位置已被占用：' + dst);
          await fs.promises.rename(backup, dst);
          retainBackup = false;
        } catch (restoreError) {
          throw new Error('原子交付失败，原文件仍有完整备份。' + restore, {
            cause: new AggregateError([error, restoreError]),
          });
        }
      }
      throw error;
    }
  } finally {
    if (!retainBackup) await rmSafeAsync(swap);
  }
}

function readFrozenArtifact(value: unknown): RunManifestArtifactEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('冻结清单产物条目无效');
  const { file, bytes, sha256 } = value as Record<string, unknown>;
  if (typeof file !== 'string' || sanitizeDeliveryRelPath(file) !== file || isSmokeArtifactPath(file)
    || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0
    || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error('冻结清单包含无效或不安全的产物条目');
  return { file, bytes, sha256 };
}

export async function verifyFrozenDelivery(localOutputDir: string, runId: string, manifestSha256: string): Promise<RunManifestArtifactEntry[]> {
  const rootDir = path.resolve(localOutputDir);
  const rootStat = await fs.promises.lstat(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('训练交付目录不是受控常规目录');
  const realRoot = await fs.promises.realpath(rootDir);
  const ownedFile = async (rel: string): Promise<{ file: string; bytes: number }> => {
    const file = path.join(realRoot, ...rel.split('/'));
    const stat = await fs.promises.lstat(file);
    if (stat.isSymbolicLink() || !stat.isFile() || !isWithin(realRoot, await fs.promises.realpath(file))) {
      throw new Error('产物不是受控常规文件：'+rel);
    }
    return {file, bytes: stat.size };
  };
  const manifestFile = (await ownedFile('run_manifest.json')).file;
  const raw = await fs.promises.readFile(manifestFile);
  const actualDigest = crypto.createHash('sha256').update(raw).digest('hex');
  if (actualDigest !== manifestSha256) throw new Error('run_manifest.json 与原始摘要不符');
  const data = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
  if ((data.schemaVersion !== 2 && data.schemaVersion !== 3) || data.runId !== runId || !data.config || typeof data.config !== 'object'
    || Array.isArray(data.config) || !Array.isArray(data.artifacts)) throw new Error('冻结清单缺少任务、配置或产物证据');
  const entries = data.artifacts.map(readFrozenArtifact);
  const names = new Set<string>();
  for (const entry of entries) {
    const key = normCmp(entry.file);
    if (names.has(key)) throw new Error('冻结清单包含重复文件：'+entry.file);
    names.add(key);
    const actual = await ownedFile(entry.file);
    if (actual.bytes !== entry.bytes || await computeFileSha256(actual.file) !== entry.sha256) {
      throw new Error('产物与原始字节数或 SHA-256 不符：'+entry.file);
    }
  }
  return entries;
}

export async function createFrozenArchiveCopy(
  localOutputDir: string, runId: string, manifestSha256: string, files: readonly RunManifestArtifactEntry[],
): Promise<string> {
  const externalStage = await fs.promises.mkdtemp(path.join(path.dirname(localOutputDir), '.stelaxis-delivery-archive-'));
  try {
    const realLocalRoot = await fs.promises.realpath(localOutputDir);
    for (const rel of ['run_manifest.json', ...files.map((file) => file.file)]) {
      if (sanitizeDeliveryRelPath(rel) !== rel) throw new Error('无法安全复制冻结产物：' + rel);
      const input = path.join(localOutputDir, ...rel.split('/'));
      const output = path.join(externalStage, ...rel.split('/'));
      const stat = await fs.promises.lstat(input);
      if (stat.isSymbolicLink() || !stat.isFile() || !isWithin(realLocalRoot, await fs.promises.realpath(input))) {
        throw new Error('无法安全复制冻结产物：' + rel);
      }
      await fs.promises.mkdir(path.dirname(output), { recursive: true });
      await fs.promises.copyFile(input, output, fs.constants.COPYFILE_FICLONE);
    }
    await verifyFrozenDelivery(externalStage, runId, manifestSha256);
    return externalStage;
  } catch (error) {
    await rmSafeAsync(externalStage);
    throw error;
  }
}
