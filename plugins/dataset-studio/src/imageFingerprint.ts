import crypto from 'node:crypto';
import zlib from 'node:zlib';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_FINGERPRINT_PIXELS = 2048 * 2048;

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

export function computePngRgbFingerprint(buf: Buffer): Uint8Array | null {
  if (buf.length < 45 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24] ?? 0;
  const colorType = buf[25] ?? 255;
  const interlace = buf[28] ?? 255;
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (bitDepth !== 8 || channels === 0 || interlace !== 0 || width < 1 || height < 1 || width * height > MAX_FINGERPRINT_PIXELS) {
    return null;
  }
  const idatParts: Buffer[] = [];
  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    if (len > 0x7fffffff || off + 12 + len > buf.length) return null;
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    if (type === 'IDAT') idatParts.push(buf.subarray(off + 8, off + 8 + len));
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (idatParts.length === 0) return null;
  const rowBytes = width * channels;
  const expectedRaw = (rowBytes + 1) * height;
  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatParts), { maxOutputLength: expectedRaw + 64 });
  } catch {
    return null;
  }
  if (raw.length < expectedRaw) return null;

  const sums = new Float64Array(8 * 8 * 3);
  const counts = new Uint32Array(64);
  let prev = new Uint8Array(rowBytes);
  let curr = new Uint8Array(rowBytes);

  for (let y = 0; y < height; y++) {
    const srcOff = y * (rowBytes + 1);
    const filterType = raw[srcOff] ?? 0;
    for (let i = 0; i < rowBytes; i++) {
      const x = raw[srcOff + 1 + i] ?? 0;
      const a = i >= channels ? (curr[i - channels] ?? 0) : 0;
      const b = prev[i] ?? 0;
      const c = i >= channels ? (prev[i - channels] ?? 0) : 0;
      let val = x;
      if (filterType === 1) val = (x + a) & 0xff;
      else if (filterType === 2) val = (x + b) & 0xff;
      else if (filterType === 3) val = (x + ((a + b) >>> 1)) & 0xff;
      else if (filterType === 4) val = (x + paethPredictor(a, b, c)) & 0xff;
      curr[i] = val;
    }
    const gy = Math.min(7, Math.floor((y * 8) / height));
    for (let x = 0; x < width; x++) {
      const gx = Math.min(7, Math.floor((x * 8) / width));
      const cell = gy * 8 + gx;
      const px = x * channels;
      const r = curr[px] ?? 0;
      const g = channels >= 3 ? (curr[px + 1] ?? r) : r;
      const b = channels >= 3 ? (curr[px + 2] ?? r) : r;
      sums[cell * 3] = (sums[cell * 3] ?? 0) + r;
      sums[cell * 3 + 1] = (sums[cell * 3 + 1] ?? 0) + g;
      sums[cell * 3 + 2] = (sums[cell * 3 + 2] ?? 0) + b;
      counts[cell] = (counts[cell] ?? 0) + 1;
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }

  const out = new Uint8Array(192);
  for (let c = 0; c < 64; c++) {
    const n = counts[c] ?? 0;
    if (n > 0) {
      out[c * 3] = Math.round((sums[c * 3] ?? 0) / n);
      out[c * 3 + 1] = Math.round((sums[c * 3 + 1] ?? 0) / n);
      out[c * 3 + 2] = Math.round((sums[c * 3 + 2] ?? 0) / n);
    }
  }
  return out;
}

export function extractJpegScanHash(buf: Buffer): string | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let off = 2;
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) return null;
    while (off < buf.length && buf[off] === 0xff) off++;
    if (off >= buf.length) return null;
    const marker = buf[off++] ?? 0;
    if (marker === 0xd9) return null;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (off + 2 > buf.length) return null;
    const segLen = buf.readUInt16BE(off);
    if (segLen < 2 || off + segLen > buf.length) return null;
    if (marker === 0xda) {
      const scanStart = off + segLen;
      if (scanStart >= buf.length) return null;
      return crypto.createHash('sha256').update(buf.subarray(scanStart)).digest('hex');
    }
    off += segLen;
  }
  return null;
}

export function computeByteHistogram(buf: Buffer): Float64Array {
  const bins = new Float64Array(16);
  if (buf.length === 0) return bins;
  for (let i = 0; i < buf.length; i++) {
    const idx = (buf[i] ?? 0) >>> 4;
    bins[idx] = (bins[idx] ?? 0) + 1;
  }
  const inv = 1 / buf.length;
  for (let i = 0; i < 16; i++) {
    bins[i] = (bins[i] ?? 0) * inv;
  }
  return bins;
}

export function rgbMad(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return Number.POSITIVE_INFINITY;
  let total = 0;
  for (let i = 0; i < len; i++) {
    total += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
  }
  return total / len;
}

export function histL1(a: Float64Array, b: Float64Array): number {
  let total = 0;
  for (let i = 0; i < 16; i++) {
    total += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
  }
  return total;
}
