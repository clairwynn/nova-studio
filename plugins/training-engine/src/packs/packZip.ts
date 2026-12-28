import AdmZip from 'adm-zip';
import { crc32, inflateRawSync } from 'node:zlib';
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

/** Check limits before asking adm-zip to index names or inflate anything. */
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
    items.push({ file, directory, size, compressed, flags, method, crc: data.readUInt32LE(pos + 16),
      offset: data.readUInt32LE(pos + 42) });
    pos = endPos;
  }
  if (pos !== end) invalid();
  return { items, central };
}

function checkLocal(data: Buffer, item: ZipItem, next: number): void {
  const { offset, flags, method, crc, compressed, size, file, directory } = item;
  if (offset + 30 > next || data.readUInt32LE(offset) !== 0x04034b50 ||
      data.readUInt16LE(offset + 6) !== flags || data.readUInt16LE(offset + 8) !== method) invalid();
  const nameEnd = offset + 30 + data.readUInt16LE(offset + 26);
  if (!data.subarray(offset + 30, nameEnd).equals(Buffer.from(file + (directory ? '/' : '')))) invalid();
  const end = nameEnd + data.readUInt16LE(offset + 28) + compressed;
  if (end > next) invalid();
  let fields = offset + 14;
  if (flags & 8) {
    fields = next === end + 16 && data.readUInt32LE(end) === 0x08074b50 ? end + 4 : end;
    if (fields + 12 !== next) invalid();
  } else if (end !== next) invalid();
  if (data.readUInt32LE(fields) !== crc || data.readUInt32LE(fields + 4) !== compressed ||
    data.readUInt32LE(fields + 8) !== size) invalid();
}

/** Accept either the directory contents or one wrapper directory from a Git archive. */
export function readPackZip(data: Buffer): Map<string, Buffer> {
  try {
    const { items, central } = index(data);
    const local = [...items].sort((a, b) => a.offset - b.offset);
    if (local[0]?.offset !== 0) invalid();
    local.forEach((item, n) => checkLocal(data, item, local[n + 1]?.offset ?? central));
    const entries = new AdmZip(data, { noSort: true }).getEntries();
    if (entries.length !== items.length) invalid();
    const candidates = items.filter((item) => !item.directory && /^(?:[^/]+\/)?pack\.json$/.test(item.file));
    if (candidates.length !== 1) invalid();
    const prefix = candidates[0]!.file.slice(0, -'pack.json'.length);
    const contents = new Map<string, Buffer>();
    for (const [i, item] of items.entries()) {
      const entry = entries[i]!;
      const name = item.file + (item.directory ? '/' : '');
      if (!name.startsWith(prefix) || entry.entryName !== name ||
          entry.header.offset !== item.offset || entry.header.size !== item.size ||
          entry.header.compressedSize !== item.compressed || entry.isDirectory !== item.directory) invalid();
      const raw = entry.getCompressedData();
      if (raw.length !== item.compressed) invalid();
      const file = item.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(1, item.size) });
      if (file.length !== item.size || crc32(file) !== item.crc) invalid();
      if (!item.directory) contents.set(item.file.slice(prefix.length), file);
    }
    return contents;
  } catch (error) {
    if (error instanceof PackError) throw error;
    return invalid();
  }
}
