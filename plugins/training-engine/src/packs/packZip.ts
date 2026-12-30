import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createInflateRaw } from 'node:zlib';
import {
  checkedText, MAX_PACK_BYTES, MAX_PACK_ENTRIES, PackError, PortablePaths, rejectPath, rejectSize,
} from './packSecurity.js';

function invalid(): never {
  throw new PackError('PACK_ZIP_INVALID', '模型包 ZIP 目录、成员或校验值无效');
}

interface ZipItem {
  file: string;
  directory: boolean;
  flags: number;
  method: number;
  size: number;
  compressed: number;
  crc: number;
  offset: number;
}

/** Validate central directory structure, paths and declared limits before inflating anything. */
function index(data: Buffer): { items: ZipItem[]; central: number } {
  if (data.length > MAX_PACK_BYTES) rejectSize();
  if (data.length < 22 || data.readUInt32LE(0) !== 0x04034b50) invalid();
  let end = data.length - 22;
  const start = Math.max(0, end - 0xffff);
  while (end >= start && data.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < start || end + 22 + data.readUInt16LE(end + 20) !== data.length || data.readUInt32LE(end + 4)) invalid();
  const count = data.readUInt16LE(end + 10);
  if (!count || count !== data.readUInt16LE(end + 8)) invalid();
  if (count > MAX_PACK_ENTRIES) rejectSize();
  const central = data.readUInt32LE(end + 16);
  if (central + data.readUInt32LE(end + 12) !== end) invalid();
  const paths = new PortablePaths();
  const items: ZipItem[] = [];
  let pos = central;
  for (let n = 0; n < count; n++) {
    if (pos + 46 > end || data.readUInt32LE(pos) !== 0x02014b50 || data.readUInt16LE(pos + 34)) invalid();
    const flags = data.readUInt16LE(pos + 8);
    const method = data.readUInt16LE(pos + 10);
    if ((flags & ~0x080e) || (method !== 0 && method !== 8)) invalid();
    const nlen = data.readUInt16LE(pos + 28);
    const endPos = pos + 46 + nlen + data.readUInt16LE(pos + 30) + data.readUInt16LE(pos + 32);
    if (endPos > end || nlen > 2048) invalid();
    const rawName = data.subarray(pos + 46, pos + 46 + nlen);
    const name = checkedText(rawName);
    if (!Buffer.from(name).equals(rawName)) rejectPath();
    const directory = name.endsWith('/');
    const file = directory ? name.slice(0, -1) : name;
    const attr = data.readUInt32LE(pos + 38);
    const mode = (attr >>> 16) & 0o170000;
    if ((attr & 0x400) || (mode && mode !== (directory ? 0o040000 : 0o100000))) rejectPath();
    const size = data.readUInt32LE(pos + 24);
    const compressed = data.readUInt32LE(pos + 20);
    if (compressed > data.length || (method === 0 && compressed !== size)) invalid();
    paths.add(file, directory, size);
    items.push({
      file, directory, size, compressed, flags, method,
      crc: data.readUInt32LE(pos + 16), offset: data.readUInt32LE(pos + 42),
    });
    pos = endPos;
  }
  if (pos !== end) invalid();
  return { items, central };
}

function checkLocal(data: Buffer, item: ZipItem, next: number): number {
  const { offset, flags, method, crc, compressed, size, file, directory } = item;
  if (offset + 30 > next || data.readUInt32LE(offset) !== 0x04034b50 ||
      data.readUInt16LE(offset + 6) !== flags || data.readUInt16LE(offset + 8) !== method) invalid();
  const nameEnd = offset + 30 + data.readUInt16LE(offset + 26);
  if (!data.subarray(offset + 30, nameEnd).equals(Buffer.from(file + (directory ? '/' : '')))) invalid();
  const payloadStart = nameEnd + data.readUInt16LE(offset + 28);
  const end = payloadStart + compressed;
  if (end > next) invalid();
  let fields = offset + 14;
  if (flags & 8) {
    fields = next === end + 16 && data.readUInt32LE(end) === 0x08074b50 ? end + 4 : end;
    if (fields + 12 !== next) invalid();
  } else if (end !== next) invalid();
  if (data.readUInt32LE(fields) !== crc || data.readUInt32LE(fields + 4) !== compressed ||
      data.readUInt32LE(fields + 8) !== size) invalid();
  return payloadStart;
}

async function inflateBounded(
  raw: Buffer, expectedSize: number, expectedCrc: number, maxRemaining: number,
): Promise<Buffer> {
  const cap = Math.min(expectedSize, maxRemaining);
  const chunks: Buffer[] = [];
  let expanded = 0;
  let checksum = 0;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      expanded += chunk.length;
      if (expanded > cap) {
        done(new PackError('PACK_SIZE_LIMIT', '模型包解压体积超出声明或安全上限', 413));
        return;
      }
      checksum = crc32(chunk, checksum);
      chunks.push(chunk);
      done();
    },
    final(done) {
      if (expanded !== expectedSize || checksum !== expectedCrc) {
        done(new PackError('PACK_ZIP_INVALID', '模型包 ZIP 目录、成员或校验值无效'));
        return;
      }
      done();
    },
  });
  const input = raw.length ? Readable.from([raw]) : Readable.from([]);
  await pipeline(input, createInflateRaw(), sink);
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, expanded);
}

/** Accept either the directory contents or one wrapper directory from a Git archive. */
export async function readPackZip(data: Buffer): Promise<Map<string, Buffer>> {
  try {
    const { items, central } = index(data);
    const local = [...items].sort((a, b) => a.offset - b.offset);
    if (local[0]?.offset !== 0) invalid();
    const payloadOffsets = new Map<ZipItem, number>();
    local.forEach((item, n) => {
      payloadOffsets.set(item, checkLocal(data, item, local[n + 1]?.offset ?? central));
    });
    const candidates = items.filter((item) => !item.directory && /^(?:[^/]+\/)?pack\.json$/.test(item.file));
    if (candidates.length !== 1) invalid();
    const prefix = candidates[0]!.file.slice(0, -'pack.json'.length);
    const contents = new Map<string, Buffer>();
    let remaining = MAX_PACK_BYTES;
    for (const item of items) {
      const name = item.file + (item.directory ? '/' : '');
      if (!name.startsWith(prefix)) invalid();
      const payloadStart = payloadOffsets.get(item);
      if (payloadStart === undefined) invalid();
      const raw = data.subarray(payloadStart, payloadStart + item.compressed);
      if (raw.length !== item.compressed) invalid();
      if (item.directory) {
        if (item.size !== 0 || item.compressed !== 0) invalid();
        continue;
      }
      let file: Buffer;
      if (item.method === 0) {
        if (raw.length !== item.size || raw.length > remaining || crc32(raw) !== item.crc) invalid();
        file = Buffer.from(raw);
      } else {
        file = await inflateBounded(raw, item.size, item.crc, remaining);
      }
      remaining -= file.length;
      if (remaining < 0) rejectSize();
      contents.set(item.file.slice(prefix.length), file);
    }
    return contents;
  } catch (error) {
    if (error instanceof PackError) throw error;
    return invalid();
  }
}
