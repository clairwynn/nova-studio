import fs from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { logFactFromLine } from './logFacts.js';
import type { LocalComputeTools, PluginDescriptor } from '@stelaxis/plugin-sdk';
import type { StelaxisDatabase } from './db/database.js';

const deflateRawAsync = promisify(zlib.deflateRaw);

interface ZipInputEntry {
  name: string;
  data: Buffer;
}

function encodeZipArchive(entries: readonly { name: string; data: Buffer; compressed: Buffer; method: 0 | 8 }[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const crc = zlib.crc32(entry.data) >>> 0;
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(entry.method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x0021, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    localParts.push(local, entry.compressed);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(entry.method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centralParts.push(central);
    offset += local.length + entry.compressed.length;
  }
  const cdSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function buildStoredZip(entries: readonly ZipInputEntry[]): Buffer {
  return encodeZipArchive(entries.map((entry) => ({ ...entry, compressed: entry.data, method: 0 as const })));
}

async function buildDeflatedZipAsync(entries: readonly ZipInputEntry[]): Promise<Buffer> {
  const prepared = await Promise.all(
    entries.map(async (entry) => ({
      ...entry,
      compressed: await deflateRawAsync(entry.data),
      method: 8 as const,
    })),
  );
  return encodeZipArchive(prepared);
}

export interface DesktopEnvironment extends LocalComputeTools {
  version: string;
  node: string;
  dataWritable: boolean;
  freeBytes: number | null;
  providerActive: boolean;
}

const cleanVersion = (s: string) => /^\d{1,8}\.\d{1,8}\.\d{1,8}(?:\.\d{1,8})?(?=$|[-+])/.exec(s)?.[0] ?? null;
const flags = (v: unknown) => typeof v === 'boolean' ? v : null;
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
const oneOf = (value: unknown, options: string[]) => typeof value === 'string' && options.includes(value) ? value : 'other';

function category(message: unknown) {
  if (typeof message !== 'string') return 'other';
  if (/out of memory|\bOOM\b|内存不足|显存不足/i.test(message)) return 'memory';
  if (/\bNaN\b|数值异常|梯度爆炸/i.test(message)) return 'numerical';
  if (/timeout|timed out|超时/i.test(message)) return 'timeout';
  if (/disconnect|断线|掉卡|连接中断/i.test(message)) return 'connection';
  if (/校验|checksum|sha-?256/i.test(message)) return 'integrity';
  if (/quota|balance|额度|余额/i.test(message)) return 'quota';
  if (/permission|forbidden|权限/i.test(message)) return 'permission';
  if (/ENOSPC|no space|磁盘不足/i.test(message)) return 'disk';
  if (/checkpoint|断点|恢复|保存/i.test(message)) return 'checkpoint';
  if (/deliver|artifact|交付|归档/i.test(message)) return 'delivery';
  return 'other';
}

// Export an allowlisted projection. Free text may contain an unlabelled secret,
// an account name or a file path in any language, even inside an error message.
function buildArchiveEntries(db: StelaxisDatabase, plugins: readonly PluginDescriptor[], env: DesktopEnvironment): ZipInputEntry[] {
  const entries: ZipInputEntry[] = [];
  const add = (name: string, value: unknown) => {
    entries.push({ name, data: Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8') });
  };
  add('system.json', {
    schema: 1, version: cleanVersion(env.version), node: cleanVersion(env.node),
    platform: process.platform, os: cleanVersion(os.release()), arch: process.arch,
    dataWritable: flags(env.dataWritable), freeBytes: count(env.freeBytes),
    providerActive: flags(env.providerActive), wsl2: flags(env.wsl2), colabCli: flags(env.colabCli),
  });
  const names = new Map<string,string>();
  add('plugins.json', plugins.map((item, i) => {
    const raw = item.manifest.id;
    const id = item.sourceType === 'builtin' && /^stelaxis\.[a-z-]{2,48}$/.test(raw) ? raw : 'extension-' + (i + 1);
    names.set(raw,id);
    return {
      id, version: cleanVersion(item.manifest.version), api: oneOf(item.manifest.apiVersion, ['1','2','3']),
      status: oneOf(item.status, ['active','disabled','error']), enabled: flags(item.enabled),
      ...(item.lastError ? { failure: category(item.lastError) } : {}),
    };
  }));
  const rows = db.db.prepare(
    'SELECT e.run_id,e.seq,e.created_at,e.level,e.step,substr(e.message,1,2048) AS excerpt,r.plugin_id,r.kind ' +
    'FROM run_events e JOIN runs r ON r.id=e.run_id ORDER BY e.id DESC LIMIT 100',
  ).all();
  const runs = new Map<string,number>();
  add('events.json', rows.reverse().map(row => {
    const key = String(row.run_id);
    if (!runs.has(key)) runs.set(key,runs.size+1);
    return {
      run: runs.get(key), plugin: names.get(String(row.plugin_id)) ?? 'unknown',
      kind: oneOf(row.kind, ['train','comfyui','workload']),
      seq: count(row.seq), at: count(row.created_at), step: count(row.step),
      level: oneOf(row.level, ['info','metric','warn','error']), event: category(row.excerpt),
    };
  }));
  return entries;
}

export function diagnosticBundle(db: StelaxisDatabase, plugins: readonly PluginDescriptor[], env: DesktopEnvironment): Buffer {
  return buildStoredZip(buildArchiveEntries(db, plugins, env));
}

async function logTail(filename: string | undefined) {
  if (!filename) return [];
  const lines: Array<NonNullable<ReturnType<typeof logFactFromLine>>> = [];
  for (let index = 0; index < 5 && lines.length < 500; index++) {
    const name = index === 0 ? filename : `${filename}.${index}`;
    try {
      if (!(await fs.lstat(name)).isFile()) continue;
      const file = await fs.open(name, 'r');
      try {
        const { size } = await file.stat();
        const bytes = Buffer.alloc(Math.min(size, 256 * 1024));
        const start = size - bytes.length;
        const { bytesRead } = await file.read(bytes, 0, bytes.length, start);
        const candidates = bytes.toString('utf8', 0, bytesRead).split('\n');
        if (start !== 0) candidates.shift();
        const safe = candidates.map(logFactFromLine).filter(item => item !== null);
        lines.unshift(...safe.slice(-(500 - lines.length)));
      } finally { await file.close(); }
    } catch { /* A missing or rotating file may be skipped. */ }
  }
  return lines;
}

export async function diagnosticBundleWithLogs(
  db: StelaxisDatabase, plugins: readonly PluginDescriptor[], env: DesktopEnvironment,
  logs: { kernel?: string; server: string },
): Promise<Buffer> {
  const entries = buildArchiveEntries(db, plugins, env);
  const [kernel, server] = await Promise.all([logTail(logs.kernel), logTail(logs.server)]);
  entries.push(
    { name: 'kernel-log.json', data: Buffer.from(JSON.stringify(kernel), 'utf8') },
    { name: 'server-log.json', data: Buffer.from(JSON.stringify(server), 'utf8') },
  );
  return buildDeflatedZipAsync(entries);
}
