import fs from 'node:fs';
import fileIO from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync as SourceDatabase } from 'node:sqlite';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const suffixes = ['', '-wal', '-shm', '-journal'] as const;
const snapshotFiles = ['', '-wal'] as const;

export class LegacyDatabaseOverlapError extends Error {
  readonly code = 'LEGACY_DATABASE_OVERLAP';
  constructor() {
    super('当前数据库与旧版数据库路径重叠，已阻止写入');
  }
}

function normalized(file: string): string {
  const absolute = path.resolve(file);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function identity(file: string): string | undefined {
  const item = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!item) return;
  return item.ino ? item.dev + ':' + item.ino : normalized(fs.realpathSync.native(file));
}

// Check before opening the writable connection. SQLite may write its WAL or SHM during open.
export function assertSeparateDatabase(destination: string, source?: string): void {
  if (!source || destination === ':memory:') return;
  const dest = suffixes.map((suffix) => destination + suffix);
  const previous = suffixes.map((suffix) => source + suffix);
  const names = new Set(dest.map(normalized));
  if (previous.some((file) => names.has(normalized(file)))) throw new LegacyDatabaseOverlapError();
  const keys = new Set(dest.map(identity).filter((key) => key !== undefined));
  if (keys.size === 0) return;
  for (const file of previous) {
    const key = identity(file);
    if (key && keys.has(key)) throw new LegacyDatabaseOverlapError();
  }
}

function fileStamp(file: string): string | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('旧版数据文件类型不受支持');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function assertStableSource(file: string): void {
  const journal = fs.lstatSync(file + '-journal', { throwIfNoEntry: false });
  if (journal && (!journal.isFile() || journal.size > 0)) throw new Error('旧库正在恢复或写入');
}

// A read-only SQLite handle can still create or update -shm beside the original file.
// Read the DB and WAL as files. Leave the ephemeral WAL index for SQLite to rebuild in isolation.
function copySnapshot(source: string, dest: string): void {
  assertStableSource(source);
  const before = snapshotFiles.map((suffix) => fileStamp(source + suffix));
  if (!before[0]) throw new Error('未找到旧库');
  for (const [index, suffix] of snapshotFiles.entries()) {
    if (!before[index]) continue;
    fs.copyFileSync(source + suffix, dest + suffix, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(dest + suffix, 0o600);
  }
  for (const [index, suffix] of snapshotFiles.entries()) {
    if (before[index] !== fileStamp(source + suffix)) throw new Error('旧库正在变化');
  }
  assertStableSource(source);
  if (before[1]) checkWalLayout(dest + '-wal');
}

function checkWalLayout(file: string): void {
  const size = fs.statSync(file).size;
  if (!size) return;
  const fd = fs.openSync(file, 'r');
  try {
    const header = Buffer.alloc(32);
    if (fs.readSync(fd, header, 0, header.length, 0) !== header.length) throw new Error('旧库日志不完整');
    const magic = header.readUInt32BE(0);
    const pageSize = header.readUInt32BE(8);
    if ((magic !== 0x377f0682 && magic !== 0x377f0683)
      || pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0
      || (size - 32) % (pageSize + 24) !== 0) throw new Error('旧库日志格式异常');
  } finally {
    fs.closeSync(fd);
  }
}

export class LegacySchemaError extends Error {}

function readSnapshot<T>(copy: string, consume: (snapshot: SourceDatabase) => T): T {
    const db = new DatabaseSync(copy, { readOnly: true, allowExtension: false });
    try {
      db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA temp_store = MEMORY;');
      const tables = db.prepare(
        "SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name IN ('runs', 'run_events')",
      ).all();
      if (tables.length !== 2) throw new LegacySchemaError('旧版历史记录版本不受支持');
      if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw new Error('旧版历史记录不可用');
      try { return consume(db); }
      catch (error) {
        if (error instanceof Error && /no such (?:table|column)/i.test(error.message)) {
          throw new LegacySchemaError('旧版历史记录版本不受支持', { cause: error });
        }
        throw error;
      }
    } finally {
      db.close();
    }
}

export function withLegacySnapshot<T>(source: string, consume: (snapshot: SourceDatabase) => T): T {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-history-'));
  const copy = path.join(scratch, 'snapshot.db');
  try {
    copySnapshot(source, copy);
    return readSnapshot(copy, consume);
  } finally {
    try { fs.rmSync(scratch, { recursive: true, force: true }); }
    catch { console.warn('[legacy-history] temporary snapshot cleanup failed'); }
  }
}

export async function withLegacySnapshotAsync<T>(source: string, consume: (snapshot: SourceDatabase) => T): Promise<T> {
  const scratch = await fileIO.mkdtemp(path.join(os.tmpdir(), 'stelaxis-history-'));
  const copy = path.join(scratch, 'snapshot.db');
  try {
    assertStableSource(source);
    const before = snapshotFiles.map(suffix => fileStamp(source + suffix));
    if (!before[0]) throw new Error('未找到旧库');
    for (const [index, suffix] of snapshotFiles.entries()) {
      if (!before[index]) continue;
      await fileIO.copyFile(source + suffix, copy + suffix, fs.constants.COPYFILE_EXCL);
      await fileIO.chmod(copy + suffix, 0o600);
    }
    if (snapshotFiles.some((suffix, index) => before[index] !== fileStamp(source + suffix))) {
      throw new Error('旧库正在变化');
    }
    assertStableSource(source);
    if (before[1]) checkWalLayout(copy + '-wal');
    return readSnapshot(copy, consume);
  } finally {
    try { await fileIO.rm(scratch, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 }); }
    catch { console.warn('[legacy-history] temporary snapshot cleanup failed'); }
  }
}
