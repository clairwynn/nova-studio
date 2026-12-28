import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizePathForCmp, resolveSingleSegmentChild } from './pathSafety.js';

type DatasetEntryKind = 'junction' | 'folder';

export class DatasetDeleteConflict extends Error {
  constructor(message = '数据集已变更，请重新核对后再移除') {
    super(message);
  }
}

function objectKey(stat: fs.BigIntStats): string | undefined {
  if (stat.ino === 0n || stat.birthtimeNs <= 0n) return undefined;
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function readRoot(root: string) {
  const real = fs.realpathSync.native(root);
  const stat = fs.statSync(real, { bigint: true });
  const id = objectKey(stat);
  if (!stat.isDirectory() || !id) return undefined;
  return { real, key: JSON.stringify([normalizePathForCmp(path.resolve(root)), normalizePathForCmp(real), id]) };
}

function readEntry(entry: string) {
  const stat = fs.lstatSync(entry, { bigint: true });
  const id = objectKey(stat);
  const kind: DatasetEntryKind | undefined = stat.isSymbolicLink() ? 'junction' : stat.isDirectory() ? 'folder' : undefined;
  if (!kind || !id) return undefined;
  const link = kind === 'junction' ? fs.readlinkSync(entry) : '';
  return { kind, key: JSON.stringify([id, kind, link]) };
}

function inspect(root: string, name: string) {
  // Windows accepts some spellings as aliases for a different directory entry.
  if (/[. ]$/.test(name)) return undefined;
  try {
    const scope = readRoot(root);
    const entryPath = scope && resolveSingleSegmentChild(scope.real, name);
    const entry = entryPath && readEntry(entryPath);
    if (!scope || !entryPath || !entry) return undefined;
    const tag = createHash('sha256').update(JSON.stringify([scope.key, normalizePathForCmp(entryPath), entry.key])).digest('hex');
    return { scope, entryPath, entry, tag };
  } catch {
    return undefined;
  }
}

export const datasetDeleteTag = (root: string, name: string, mode: DatasetEntryKind): string | undefined => {
  const current = inspect(root, name);
  return current?.entry.kind === mode ? current.tag : undefined;
};

export function removeConfirmedDataset(root: string, name: string, expectedTag?: string): { action: 'unlinked' | 'deleted' } {
  const confirmed = inspect(root, name);
  if (!confirmed || (expectedTag !== undefined && confirmed.tag !== expectedTag)) throw new DatasetDeleteConflict();

  const holding = fs.mkdtempSync(path.join(confirmed.scope.real, '.stelaxis-remove-'));
  const detached = path.join(holding, 'dataset');
  let preserve = false;
  try {
    if (inspect(root, name)?.tag !== confirmed.tag) throw new DatasetDeleteConflict();
    fs.renameSync(confirmed.entryPath, detached);
    preserve = true;
    // Verify the detached object before unlinking or recursively removing anything.
    if (readRoot(root)?.key !== confirmed.scope.key || readEntry(detached)?.key !== confirmed.entry.key) {
      throw new DatasetDeleteConflict(`数据集在移除时发生变化，原件已保留在 ${detached}`);
    }
    if (confirmed.entry.kind === 'junction') fs.unlinkSync(detached);
    else fs.rmSync(detached, { recursive: true });
    preserve = false;
    return { action: confirmed.entry.kind === 'junction' ? 'unlinked' : 'deleted' };
  } catch (error) {
    if (preserve && !(error instanceof DatasetDeleteConflict)) {
      throw new DatasetDeleteConflict(`移除未完成，请检查保留位置 ${detached}`);
    }
    throw error;
  } finally {
    if (!preserve) {
      try { fs.rmdirSync(holding); } catch { /* A holding directory is only cleaned up if empty. */ }
    }
  }
}
