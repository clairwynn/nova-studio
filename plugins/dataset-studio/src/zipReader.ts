import {archiveSize,archiveStream,readArchive,type ArchiveSource} from './archiveSource.js';
import type {Readable} from 'node:stream';

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

export interface ZipEntryHeader {
  attr: number;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
}

export interface ZipCentralEntry {
  rawEntryName: Buffer;
  isDirectory: boolean;
  header: ZipEntryHeader;
  compressedStream(): Promise<Readable>;
}

function toSafeNumber(value: bigint, label: string): number {
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 0) throw new Error(`ZIP ${label}超出安全整数范围`);
  return num;
}

function findEocdOffset(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= minOffset; offset--) {
    if (buffer.readUInt32LE(offset) !== EOCD_SIG) continue;
    const commentLen = buffer.readUInt16LE(offset + 20);
    if (offset + 22 + commentLen === buffer.length) return offset;
  }
  throw new Error('无效的 ZIP 压缩包：缺少目录尾记录');
}

function parseZip64Extra(extra: Buffer, size: number, compressedSize: number, localOffset: number) {
  let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(cursor);
    const dataSize = extra.readUInt16LE(cursor + 2);
    const dataStart = cursor + 4;
    if (dataStart + dataSize > extra.length) break;
    if (headerId === 0x0001) {
      let pos = dataStart;
      const end = dataStart + dataSize;
      if (size === 0xffffffff && pos + 8 <= end) {
        size = toSafeNumber(extra.readBigUInt64LE(pos), '原始大小');
        pos += 8;
      }
      if (compressedSize === 0xffffffff && pos + 8 <= end) {
        compressedSize = toSafeNumber(extra.readBigUInt64LE(pos), '压缩大小');
        pos += 8;
      }
      if (localOffset === 0xffffffff && pos + 8 <= end) {
        localOffset = toSafeNumber(extra.readBigUInt64LE(pos), '偏移量');
      }
      break;
    }
    cursor = dataStart + dataSize;
  }
  return { size, compressedSize, localOffset };
}

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function* readZipEntries(
  source: ArchiveSource,
  maxFiles: number,
  signal?: AbortSignal,
): AsyncGenerator<ZipCentralEntry> {
  signal?.throwIfAborted();
  const length = archiveSize(source);
  if (length < 22) throw new Error('无效的 ZIP 压缩包');
  const start = Math.max(0,length - 22 - 0xffff - 20);
  const tail = await readArchive(source,start,length-start,signal);
  const eocdOffset = findEocdOffset(tail);
  let directoryBoundary = start + eocdOffset;
  let totalEntries = tail.readUInt16LE(eocdOffset + 10);
  let cdSize = tail.readUInt32LE(eocdOffset + 12);
  let cdOffset = tail.readUInt32LE(eocdOffset + 16);

  if (
    (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) &&
    eocdOffset >= 20 &&
    tail.readUInt32LE(eocdOffset - 20) === ZIP64_LOCATOR_SIG
  ) {
    const zip64EocdOffset = toSafeNumber(tail.readBigUInt64LE(eocdOffset - 12), 'ZIP64 偏移');
    const extended = await readArchive(source,zip64EocdOffset,56,signal);
    if (zip64EocdOffset + 56 > directoryBoundary - 20 || extended.readUInt32LE(0) !== ZIP64_EOCD_SIG) {
      throw new Error('无效的 ZIP64 目录记录');
    }
    directoryBoundary = zip64EocdOffset;
    totalEntries = toSafeNumber(extended.readBigUInt64LE(32), '条目数');
    cdSize = toSafeNumber(extended.readBigUInt64LE(40), '目录大小');
    cdOffset = toSafeNumber(extended.readBigUInt64LE(48), '目录偏移');
  }

  if (totalEntries > maxFiles) throw new Error('压缩包条目数超出上限');
  if (cdOffset > directoryBoundary || cdSize > directoryBoundary - cdOffset) {
    throw new Error('ZIP 中央目录范围无效');
  }

  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  // One read-ahead window for small directory records. Large comments are skipped.
  let windowStart = -1, windowBytes:Buffer = Buffer.alloc(0);
  async function directoryAt(offset:number,bytes:number) {
    if (offset < cdOffset || offset > cdEnd-bytes) throw new Error('ZIP 中央目录条目损坏');
    if (windowStart < 0 || offset < windowStart || offset+bytes > windowStart+windowBytes.length) {
      windowStart = offset;
      windowBytes = await readArchive(source,offset,Math.min(cdEnd-offset,Math.max(65536,bytes)),signal);
    }
    return windowBytes.subarray(offset-windowStart,offset-windowStart+bytes);
  }
  for (let index = 0; index < totalEntries; index++) {
    if (index > 0 && (index & 0xff) === 0) {
      signal?.throwIfAborted();
      await yieldTick();
    }
    const fixed = await directoryAt(cursor,46);
    if (fixed.readUInt32LE(0) !== CD_SIG) {
      throw new Error('ZIP 中央目录条目损坏');
    }
    const flags = fixed.readUInt16LE(8);
    const method = fixed.readUInt16LE(10);
    const crc = fixed.readUInt32LE(16);
    const rawCompressedSize = fixed.readUInt32LE(20);
    const rawSize = fixed.readUInt32LE(24);
    const nameLen = fixed.readUInt16LE(28);
    const extraLen = fixed.readUInt16LE(30);
    const commentLen = fixed.readUInt16LE(32);
    const attr = fixed.readUInt32LE(38);
    const rawLocalOffset = fixed.readUInt32LE(42);
    const nameStart = cursor + 46;
    const extraStart = nameStart + nameLen;
    const nextCursor = extraStart + extraLen + commentLen;
    if (nextCursor > cdEnd) throw new Error('ZIP 条目元数据越界');

    const metadata = await directoryAt(nameStart,nameLen+extraLen);
    const rawEntryName = metadata.subarray(0,nameLen);
    const extra = metadata.subarray(nameLen);
    const { size, compressedSize, localOffset } =
      rawSize === 0xffffffff || rawCompressedSize === 0xffffffff || rawLocalOffset === 0xffffffff
        ? parseZip64Extra(extra, rawSize, rawCompressedSize, rawLocalOffset)
        : { size: rawSize, compressedSize: rawCompressedSize, localOffset: rawLocalOffset };

    const lastByte = rawEntryName.length > 0 ? rawEntryName[rawEntryName.length - 1] : 0;
    const unixMode = (attr >>> 16) & 0o170000;
    const isDirectory = lastByte === 0x2f || lastByte === 0x5c || unixMode === 0o040000;
    const header: ZipEntryHeader = { attr, flags, method, crc, compressedSize, size };

    yield {
      rawEntryName,
      isDirectory,
      header,
      async compressedStream() {
        const local = await readArchive(source,localOffset,30,signal);
        if (local.readUInt32LE(0) !== LFH_SIG || local.readUInt16LE(8)!==method || (local.readUInt16LE(6)&1)!==0) {
          throw new Error('ZIP 本地文件头无效');
        }
        const lfNameLen = local.readUInt16LE(26);
        const lfExtraLen = local.readUInt16LE(28);
        const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;
        if (dataStart > cdOffset || compressedSize > cdOffset-dataStart) throw new Error('ZIP 压缩数据偏移越界');
        return archiveStream(source,dataStart,compressedSize,signal);
      },
    };
    cursor = nextCursor;
  }
}
