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
  getCompressedData(): Buffer;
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

export async function readZipEntries(
  buffer: Buffer,
  maxFiles: number,
  signal?: AbortSignal,
): Promise<ZipCentralEntry[]> {
  signal?.throwIfAborted();
  if (buffer.length < 22) throw new Error('无效的 ZIP 压缩包');
  const eocdOffset = findEocdOffset(buffer);
  let totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  let cdSize = buffer.readUInt32LE(eocdOffset + 12);
  let cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (
    (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) &&
    eocdOffset >= 20 &&
    buffer.readUInt32LE(eocdOffset - 20) === ZIP64_LOCATOR_SIG
  ) {
    const zip64EocdOffset = toSafeNumber(buffer.readBigUInt64LE(eocdOffset - 12), 'ZIP64 偏移');
    if (zip64EocdOffset + 56 > buffer.length || buffer.readUInt32LE(zip64EocdOffset) !== ZIP64_EOCD_SIG) {
      throw new Error('无效的 ZIP64 目录记录');
    }
    totalEntries = toSafeNumber(buffer.readBigUInt64LE(zip64EocdOffset + 32), '条目数');
    cdSize = toSafeNumber(buffer.readBigUInt64LE(zip64EocdOffset + 40), '目录大小');
    cdOffset = toSafeNumber(buffer.readBigUInt64LE(zip64EocdOffset + 48), '目录偏移');
  }

  if (totalEntries > maxFiles) throw new Error('压缩包条目数超出上限');
  if (cdOffset > buffer.length || cdOffset + cdSize > buffer.length) {
    throw new Error('ZIP 中央目录范围无效');
  }

  const entries: ZipCentralEntry[] = [];
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let index = 0; index < totalEntries; index++) {
    if (index > 0 && (index & 0xff) === 0) {
      signal?.throwIfAborted();
      await yieldTick();
    }
    if (cursor + 46 > cdEnd || buffer.readUInt32LE(cursor) !== CD_SIG) {
      throw new Error('ZIP 中央目录条目损坏');
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const rawCompressedSize = buffer.readUInt32LE(cursor + 20);
    const rawSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const attr = buffer.readUInt32LE(cursor + 38);
    const rawLocalOffset = buffer.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const extraStart = nameStart + nameLen;
    const nextCursor = extraStart + extraLen + commentLen;
    if (nextCursor > cdEnd) throw new Error('ZIP 条目元数据越界');

    const rawEntryName = buffer.subarray(nameStart, extraStart);
    const extra = buffer.subarray(extraStart, extraStart + extraLen);
    const { size, compressedSize, localOffset } =
      rawSize === 0xffffffff || rawCompressedSize === 0xffffffff || rawLocalOffset === 0xffffffff
        ? parseZip64Extra(extra, rawSize, rawCompressedSize, rawLocalOffset)
        : { size: rawSize, compressedSize: rawCompressedSize, localOffset: rawLocalOffset };

    const lastByte = rawEntryName.length > 0 ? rawEntryName[rawEntryName.length - 1] : 0;
    const unixMode = (attr >>> 16) & 0o170000;
    const isDirectory = lastByte === 0x2f || lastByte === 0x5c || unixMode === 0o040000;
    const header: ZipEntryHeader = { attr, flags, method, crc, compressedSize, size };

    entries.push({
      rawEntryName,
      isDirectory,
      header,
      getCompressedData() {
        if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LFH_SIG) {
          throw new Error('ZIP 本地文件头无效');
        }
        const lfNameLen = buffer.readUInt16LE(localOffset + 26);
        const lfExtraLen = buffer.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;
        if (dataStart > buffer.length) throw new Error('ZIP 压缩数据偏移越界');
        return buffer.subarray(dataStart, Math.min(buffer.length, dataStart + compressedSize));
      },
    });
    cursor = nextCursor;
  }
  return entries;
}
