import { createWriteStream } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createInflateRaw } from 'node:zlib';

const eocdSignature = 0x06054b50;
const directorySignature = 0x02014b50;
const localSignature = 0x04034b50;
const maxEntries = 2000;
const maxExpandedBytes = 100 * 1024 * 1024;
const maxDirectoryBytes = 16 * 1024 * 1024;
const names = new TextDecoder('utf-8', { fatal: true });

async function bytesAt(file: FileHandle, length: number, position: number): Promise<Buffer> {
  const body = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await file.read(body, read, length - read, position + read);
    if (bytesRead === 0) throw new Error('插件压缩包数据不完整');
    read += bytesRead;
  }
  return body;
}

async function directory(file: FileHandle) {
  const { size } = await file.stat();
  if (size < 22) throw new Error('插件压缩包数据不完整');
  const limit = Math.min(size, 22 + 65535);
  const tail = await bytesAt(file, limit, size - limit);
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) !== eocdSignature || i + 22 + tail.readUInt16LE(i + 20) !== tail.length) continue;
    const entries = tail.readUInt16LE(i + 10);
    const length = tail.readUInt32LE(i + 12);
    const offset = tail.readUInt32LE(i + 16);
    if (!entries || entries > maxEntries || length > maxDirectoryBytes || offset + length !== size - limit + i ||
        tail.readUInt32LE(i + 4) !== 0 || tail.readUInt16LE(i + 8) !== entries) {
      throw new Error('插件压缩包目录大小、文件数或分卷信息无效');
    }
    return { entries, offset, body: await bytesAt(file, length, offset) };
  }
  throw new Error('插件压缩包缺少文件目录');
}

interface Entry {
  name: string;
  nameBytes: Buffer;
  isDirectory: boolean;
  flags: number;
  method: number;
  crc: number;
  compressed: number;
  expanded: number;
  localOffset: number;
}

function readEntries(body: Buffer, count: number): Entry[] {
  const entries: Entry[] = [];
  let total = 0;
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > body.length || body.readUInt32LE(cursor) !== directorySignature) {
      throw new Error('插件压缩包目录项无效');
    }
    const header = body.subarray(cursor, cursor + 46);
    const flags = header.readUInt16LE(8);
    const method = header.readUInt16LE(10);
    const nameLength = header.readUInt16LE(28);
    const next = cursor + 46 + nameLength + header.readUInt16LE(30) + header.readUInt16LE(32);
    if (!nameLength || nameLength > 4096 || next > body.length || header.readUInt16LE(34) !== 0) {
      throw new Error('插件压缩包目录项越界');
    }
    const nameBytes = body.subarray(cursor + 46, cursor + 46 + nameLength);
    cursor = next;
    const name = names.decode(nameBytes);
    const attr = header.readUInt32LE(38);
    const mode = (attr >>> 16) & 0o170000;
    if (mode === 0o120000 || (attr & 0x0400) !== 0) throw new Error('安全拒绝：插件压缩包不允许包含符号链接');
    if (mode !== 0 && mode !== 0o100000 && mode !== 0o040000) throw new Error('安全拒绝：插件压缩包含特殊文件');
    if ((flags & 0x41) !== 0 || (method !== 0 && method !== 8)) throw new Error('压缩包条目压缩方式无效');
    const expanded = header.readUInt32LE(24);
    const compressed = header.readUInt32LE(20);
    const isDirectory = name.endsWith('/') || name.endsWith('\\');
    if (mode === 0o040000 && !isDirectory) throw new Error('插件压缩包目录标记不一致');
    total += expanded;
    if ((isDirectory && expanded !== 0) || total > maxExpandedBytes || (method === 0 && compressed !== expanded)) {
      throw new Error('插件压缩包声明解压体积超过安全限制或格式无效');
    }
    entries.push({
      name, nameBytes, isDirectory, flags, method, compressed, expanded,
      crc: header.readUInt32LE(16), localOffset: header.readUInt32LE(42),
    });
  }
  if (cursor !== body.length) throw new Error('插件压缩包目录长度不一致');
  return entries;
}

async function locateEntry(file: FileHandle, entry: Entry, endOfData: number): Promise<number> {
  if (entry.localOffset + 30 > endOfData) throw new Error('插件压缩包条目越界');
  const header = await bytesAt(file, 30, entry.localOffset);
  const nameLength = header.readUInt16LE(26);
  const start = entry.localOffset + 30 + nameLength + header.readUInt16LE(28);
  if (start + entry.compressed > endOfData || header.readUInt32LE(0) !== localSignature ||
      header.readUInt16LE(6) !== entry.flags || header.readUInt16LE(8) !== entry.method ||
      nameLength !== entry.nameBytes.length ||
      !(await bytesAt(file, nameLength, entry.localOffset + 30)).equals(entry.nameBytes)) {
    throw new Error('插件压缩包本地条目不一致');
  }
  if ((entry.flags & 8) === 0 && (header.readUInt32LE(14) !== entry.crc ||
      header.readUInt32LE(18) !== entry.compressed || header.readUInt32LE(22) !== entry.expanded)) {
    throw new Error('插件压缩包条目大小或校验值不一致');
  }
  return start;
}

async function extractEntry(file: FileHandle, entry: Entry, start: number, target: string) {
  let expanded = 0;
  let checksum = 0;
  const guard = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      expanded += chunk.length;
      if (expanded > entry.expanded) {
        done(new Error('压缩包条目解压体积超过声明限制'));
        return;
      }
      checksum = crc32(chunk, checksum);
      done(null, chunk);
    },
    flush(done) {
      done(expanded !== entry.expanded || checksum !== entry.crc ? new Error('压缩包条目大小或校验值无效') : undefined);
    },
  });
  const input = entry.compressed ?
    file.createReadStream({ start, end: start + entry.compressed - 1, autoClose: false }) : Readable.from([]);
  const output = createWriteStream(target, { flags: 'wx', mode: 0o600 });
  if (entry.method === 8) await pipeline(input, createInflateRaw(), guard, output);
  else await pipeline(input, guard, output);
}

export async function extractPluginArchive(
  filename: string, resolveEntry: (name: string, isDirectory: boolean) => string | undefined,
) {
  const file = await fs.open(filename, 'r');
  try {
    const index = await directory(file);
    const entries = readEntries(index.body, index.entries);
    for (const entry of entries) {
      const target = resolveEntry(entry.name, entry.isDirectory);
      const start = await locateEntry(file, entry, index.offset);
      if (!target) continue;
      if (entry.isDirectory) await fs.mkdir(target, { recursive: true });
      else {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await extractEntry(file, entry, start, target);
      }
    }
  } finally {
    await file.close().catch(() => undefined);
  }
}
