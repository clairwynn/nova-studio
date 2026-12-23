import fs from 'node:fs';

export { computePngRgbFingerprint, extractJpegScanHash } from './imageFingerprint.js';

export type ImageFormat = 'png' | 'jpeg' | 'webp' | 'bmp' | 'gif' | 'unknown';

export interface ImageHeaderResult {
  ok: boolean;
  format: ImageFormat;
  width: number | null;
  height: number | null;
  reason?: string;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const MAX_DIMENSION = 100_000;
const FULL_PNG_CHECK_MAX_BYTES = 16 * 1024 * 1024;
const JPEG_INITIAL_READ_BYTES = 512 * 1024;
const JPEG_EXTENDED_READ_BYTES = 4 * 1024 * 1024;

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const fail = (format: ImageFormat, reason: string): ImageHeaderResult => ({
  ok: false,
  format,
  width: null,
  height: null,
  reason,
});

export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = (CRC_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function isValidPngBitDepth(colorType: number, bitDepth: number): boolean {
  if (colorType === 0) return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
  if (colorType === 2 || colorType === 4 || colorType === 6) return bitDepth === 8 || bitDepth === 16;
  if (colorType === 3) return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
  return false;
}

function isAsciiChunkType(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < 4; i++) {
    const b = buf[offset + i] ?? 0;
    if (!((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a))) return false;
  }
  return true;
}

function parsePng(buf: Buffer, totalSize: number): ImageHeaderResult {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return fail('png', 'bad_png_signature');
  if (buf.readUInt32BE(8) !== 13 || buf.subarray(12, 16).toString('ascii') !== 'IHDR') return fail('png', 'bad_png_ihdr');
  if (crc32(buf.subarray(12, 29)) !== buf.readUInt32BE(29)) return fail('png', 'bad_png_crc');

  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) return fail('png', 'invalid_png_dimensions');

  const bitDepth = buf[24] ?? 0;
  const colorType = buf[25] ?? 255;
  const compression = buf[26] ?? 255;
  const filter = buf[27] ?? 255;
  const interlace = buf[28] ?? 255;
  if (!isValidPngBitDepth(colorType, bitDepth) || compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
    return fail('png', 'invalid_png_ihdr_fields');
  }
  if (buf.length === totalSize) {
    let off = 8;
    let seenIdat = false;
    let seenIend = false;
    while (off + 12 <= buf.length) {
      const len = buf.readUInt32BE(off);
      if (len > 0x7fffffff || off + 12 + len > buf.length || !isAsciiChunkType(buf, off + 4)) {
        return fail('png', 'truncated_png_chunk');
      }
      const type = buf.subarray(off + 4, off + 8).toString('ascii');
      if (type === 'IDAT') seenIdat = true;
      if (type === 'IEND') {
        if (len !== 0 || crc32(buf.subarray(off + 4, off + 8)) !== buf.readUInt32BE(off + 8)) {
          return fail('png', 'invalid_png_iend');
        }
        seenIend = true;
        break;
      }
      off += 12 + len;
    }
    if (!seenIdat || !seenIend) return fail('png', 'incomplete_png_stream');
  }
  return { ok: true, format: 'png', width, height };
}

function isJpegSofMarker(m: number): boolean {
  return (m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) || (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf);
}

function parseJpeg(buf: Buffer): ImageHeaderResult {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return fail('jpeg', 'bad_jpeg_soi');
  let off = 2;
  while (off < buf.length) {
    if (buf[off] !== 0xff) return fail('jpeg', 'bad_jpeg_marker');
    while (off < buf.length && buf[off] === 0xff) off++;
    if (off >= buf.length) return fail('jpeg', 'truncated_jpeg');
    const marker = buf[off++] ?? 0;
    if (marker === 0x00) return fail('jpeg', 'bad_jpeg_marker');
    if (marker === 0xd9 || marker === 0xda) return fail('jpeg', 'jpeg_missing_sof');
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (off + 2 > buf.length) return fail('jpeg', 'truncated_jpeg_segment');
    const segLen = buf.readUInt16BE(off);
    if (segLen < 2 || off + segLen > buf.length) return fail('jpeg', 'truncated_jpeg_segment');
    if (isJpegSofMarker(marker)) {
      if (segLen < 8) return fail('jpeg', 'invalid_jpeg_sof');
      const precision = buf[off + 2] ?? 0;
      const height = buf.readUInt16BE(off + 3);
      const width = buf.readUInt16BE(off + 5);
      const components = buf[off + 7] ?? 0;
      const validPrec = precision === 8 || precision === 12 || precision === 16;
      if (!validPrec || width < 1 || height < 1 || components < 1 || segLen < 8 + components * 3) {
        return fail('jpeg', 'invalid_jpeg_sof_fields');
      }
      return { ok: true, format: 'jpeg', width, height };
    }
    off += segLen;
  }
  return fail('jpeg', 'jpeg_missing_sof');
}

function parseWebp(buf: Buffer, totalSize: number): ImageHeaderResult {
  if (buf.length < 20 || buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WEBP') {
    return fail('webp', 'bad_webp_riff');
  }
  const riffSize = buf.readUInt32LE(4);
  if (riffSize < 12 || totalSize < 8 + riffSize) return fail('webp', 'truncated_webp_riff');
  const fourcc = buf.subarray(12, 16).toString('ascii');
  const chunkSize = buf.readUInt32LE(16);
  if (chunkSize === 0 || 20 + chunkSize > totalSize) return fail('webp', 'truncated_webp_chunk');

  if (fourcc === 'VP8X') {
    if (chunkSize < 10 || buf.length < 30) return fail('webp', 'truncated_webp_vp8x');
    const width = 1 + ((buf[24] ?? 0) | ((buf[25] ?? 0) << 8) | ((buf[26] ?? 0) << 16));
    const height = 1 + ((buf[27] ?? 0) | ((buf[28] ?? 0) << 8) | ((buf[29] ?? 0) << 16));
    return width >= 1 && height >= 1 && width <= MAX_DIMENSION && height <= MAX_DIMENSION
      ? { ok: true, format: 'webp', width, height }
      : fail('webp', 'invalid_webp_dimensions');
  }
  if (fourcc === 'VP8L') {
    if (chunkSize < 5 || buf.length < 25 || buf[20] !== 0x2f) return fail('webp', 'invalid_webp_vp8l');
    const bits = buf.readUInt32LE(21);
    const width = 1 + (bits & 0x3fff);
    const height = 1 + ((bits >>> 14) & 0x3fff);
    return width >= 1 && height >= 1 ? { ok: true, format: 'webp', width, height } : fail('webp', 'invalid_webp_dimensions');
  }
  if (fourcc === 'VP8 ') {
    if (chunkSize < 10 || buf.length < 30) return fail('webp', 'truncated_webp_vp8');
    if (((buf[20] ?? 1) & 0x01) !== 0 || buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) {
      return fail('webp', 'invalid_webp_vp8_frame');
    }
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return width >= 1 && height >= 1 ? { ok: true, format: 'webp', width, height } : fail('webp', 'invalid_webp_dimensions');
  }
  return fail('webp', 'unsupported_webp_chunk');
}

function parseGifOrBmp(buf: Buffer): ImageHeaderResult | null {
  if (buf.length >= 10) {
    const hdr = buf.subarray(0, 6).toString('ascii');
    if (hdr === 'GIF87a' || hdr === 'GIF89a') {
      const width = buf.readUInt16LE(6);
      const height = buf.readUInt16LE(8);
      return width >= 1 && height >= 1 ? { ok: true, format: 'gif', width, height } : fail('gif', 'invalid_gif_dim');
    }
  }
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    const dibSize = buf.readUInt32LE(14);
    const width = dibSize >= 40 ? buf.readInt32LE(18) : buf.readUInt16LE(18);
    const height = dibSize >= 40 ? Math.abs(buf.readInt32LE(22)) : buf.readUInt16LE(20);
    return width >= 1 && height >= 1 && width <= MAX_DIMENSION && height <= MAX_DIMENSION
      ? { ok: true, format: 'bmp', width, height }
      : fail('bmp', 'invalid_bmp_dim');
  }
  return null;
}

export function inspectImageBuffer(buf: Buffer, totalSize = buf.length): ImageHeaderResult {
  if (totalSize === 0 || buf.length === 0) return fail('unknown', 'empty_file');
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return parsePng(buf, totalSize);
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) return parseJpeg(buf);
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'RIFF') return parseWebp(buf, totalSize);
  return parseGifOrBmp(buf) ?? fail('unknown', 'unrecognized_image_header');
}

function readPrefix(fd: number, size: number): Buffer {
  const buf = Buffer.allocUnsafe(size);
  const bytesRead = fs.readSync(fd, buf, 0, size, 0);
  return buf.subarray(0, bytesRead);
}

export function inspectImageFile(filePath: string): ImageHeaderResult {
  let fd: number | null = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return fail('unknown', 'empty_file');
    fd = fs.openSync(filePath, 'r');
    const head = readPrefix(fd, Math.min(st.size, 64));
    if (head.length >= 4 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
      if (st.size <= FULL_PNG_CHECK_MAX_BYTES) return parsePng(readPrefix(fd, st.size), st.size);
      const res = parsePng(head, st.size);
      if (!res.ok) return res;
      const tail = Buffer.allocUnsafe(12);
      const n = fs.readSync(fd, tail, 0, 12, st.size - 12);
      return n === 12 && tail.equals(PNG_IEND_BYTES) ? res : fail('png', 'missing_png_iend');
    }
    if (head.length >= 2 && head[0] === 0xff && head[1] === 0xd8) {
      const firstLen = Math.min(st.size, JPEG_INITIAL_READ_BYTES);
      const res = parseJpeg(readPrefix(fd, firstLen));
      if (res.ok || st.size <= firstLen) return res;
      return parseJpeg(readPrefix(fd, Math.min(st.size, JPEG_EXTENDED_READ_BYTES)));
    }
    if (head.length >= 4 && head.subarray(0, 4).toString('ascii') === 'RIFF') {
      return parseWebp(readPrefix(fd, Math.min(st.size, 128)), st.size);
    }
    return inspectImageBuffer(head, st.size);
  } catch {
    return fail('unknown', 'read_error');
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}
