import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { SyncedCheckpointRecord } from './checkpointSync.js';
import { MAX_SAFETENSORS_HEADER_BYTES, SAFETENSORS_DTYPE_BYTES } from './safetensorsCheck.js';

const DTYPE_MAP: ReadonlyMap<string, bigint> = new Map(Object.entries(SAFETENSORS_DTYPE_BYTES).map(([k, v]) => [k, BigInt(v)]));
const MAX_HDR = BigInt(MAX_SAFETENSORS_HEADER_BYTES);
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });
const [MAX_CD, MAX_ENTRIES, MAX_PKL_C, MAX_PKL_R] = [512 * 1024, 2048, 512 * 1024, 1024 * 1024];
const MODEL_PKL_RE = /(?:\.weight|_weight|\.bias|_bias|lora_a|lora_b|lora_down|lora_up|lora_te|lora_unet|model_state_dict|unet\.|transformer\.|diffusion_model\.|text_encoder\.|single_blocks|double_blocks|down_blocks|up_blocks|mid_block|to_q|to_k|to_v|to_out|conv_in|conv_out|proj_in|proj_out|time_embed|adapter_model|pytorch_lora)/i;
const OPTIM_PKL_RE = /(?:exp_avg|exp_avg_sq|momentum_buffer|weight_decay|amsgrad|square_avg|grad_avg|betas(?:$|[^a-zA-Z0-9_]|[qr])|state(?:$|[^a-zA-Z0-9_]|[qr]))/i;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
function readAtSync(fd: number, buf: Buffer, pos: number): number {
  let total = 0;
  while (total < buf.length) {
    const n = fs.readSync(fd, buf, total, buf.length - total, pos + total);
    if (n <= 0) break;
    total += n;
  }
  return total;
}

function checkSafetensorsSync(fd: number, size: bigint): string | null {
  if (size < 10n) return 'safetensors 文件过短，不足最小头长度';
  const lenBuf = Buffer.allocUnsafe(8);
  if (readAtSync(fd, lenBuf, 0) < 8) return '无法读取 safetensors 头长度前缀';
  const hdrLen = lenBuf.readBigUInt64LE(0);
  if (hdrLen < 2n || hdrLen > MAX_HDR || 8n + hdrLen > size) return 'safetensors 头部长度非法或被截断';
  const hdrBuf = Buffer.allocUnsafe(Number(hdrLen));
  if (readAtSync(fd, hdrBuf, 8) < hdrBuf.length) return 'safetensors 头部读取不完整';
  let parsed: unknown;
  try { parsed = JSON.parse(UTF8_FATAL.decode(hdrBuf)) as unknown; } catch { return 'safetensors 头部不是合法 UTF-8 JSON'; }
  if (!isObj(parsed)) return 'safetensors 头部 JSON 顶层必须为对象';
  const spans: Array<[bigint, bigint]> = [];
  for (const [k, raw] of Object.entries(parsed)) {
    if (!isObj(raw)) return `safetensors 条目 ${k} 必须为对象`;
    if (k === '__metadata__') { if (Object.values(raw).some((v) => typeof v !== 'string')) return 'safetensors __metadata__ 必须为字符串映射'; continue; }
    const dt = typeof raw.dtype === 'string' ? DTYPE_MAP.get(raw.dtype) : undefined;
    if (!dt || !Array.isArray(raw.shape) || !Array.isArray(raw.data_offsets) || raw.data_offsets.length !== 2) return `张量 ${k} 结构非法`;
    const [aRaw, bRaw] = [raw.data_offsets[0], raw.data_offsets[1]];
    if (typeof aRaw !== 'number' || typeof bRaw !== 'number' || !Number.isSafeInteger(aRaw) || !Number.isSafeInteger(bRaw) || aRaw < 0 || aRaw > bRaw) return `张量 ${k} data_offsets 非法`;
    const [a, b] = [BigInt(aRaw), BigInt(bRaw)];
    const span = b - a;
    let hasZero = false;
    for (const d of raw.shape) {
      if (typeof d !== 'number' || !Number.isSafeInteger(d) || d < 0) return `张量 ${k} shape 非法`;
      if (d === 0) hasZero = true;
    }
    let elems = hasZero ? 0n : 1n;
    if (!hasZero) {
      for (const d of raw.shape as number[]) {
        elems *= BigInt(d);
        if (elems > span) return `张量 ${k} data_offsets 长度与 shape 不匹配`;
      }
    }
    if (span !== elems * dt) return `张量 ${k} data_offsets 长度与 dtype×shape 不匹配`;
    spans.push([a, b]);
  }
  if (!spans.length) return 'safetensors 头部不包含任何模型张量';
  spans.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0));
  let prev = 0n;
  for (const [a, b] of spans) { if (a < prev) return 'safetensors 张量数据区间重叠'; prev = b; }
  return 8n + hdrLen + prev === size ? null : 'safetensors 文件总长与头部声明不闭合';
}

function checkPytorchZipSync(fd: number, size: number): string | null {
  if (size < 4) return null;
  const magic = Buffer.allocUnsafe(4);
  if (readAtSync(fd, magic, 0) < 4 || magic.readUInt32LE(0) !== 0x04034b50) return null;
  if (size < 22) return '检测到截断或损坏的 PyTorch ZIP 归档';
  const tailLen = Math.min(size, 65_557);
  const [tailStart, tail] = [size - tailLen, Buffer.allocUnsafe(tailLen)];
  if (readAtSync(fd, tail, tailStart) < 22) return '检测到截断或损坏的 PyTorch ZIP 归档';
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tailLen) { eocd = i; break; }
  }
  if (eocd < 0) return '检测到截断或损坏的 PyTorch ZIP 归档';
  const [eocdOff, totalEntries, cdSize, cdOff] = [tailStart + eocd, tail.readUInt16LE(eocd + 10), tail.readUInt32LE(eocd + 12), tail.readUInt32LE(eocd + 16)];
  if (cdSize === 0xffffffff || cdOff === 0xffffffff || totalEntries === 0xffff) {
    return eocd >= 20 && tail.readUInt32LE(eocd - 20) === 0x07064b50 ? null : '检测到截断或损坏的 PyTorch ZIP 归档';
  }
  if (cdSize < 46 || totalEntries === 0 || cdOff + cdSize > eocdOff) return '检测到截断或损坏的 PyTorch ZIP 归档';
  if (cdSize > MAX_CD) {
    const p = Buffer.allocUnsafe(4);
    return readAtSync(fd, p, cdOff) === 4 && p.readUInt32LE(0) === 0x02014b50 ? null : '检测到截断或损坏的 PyTorch ZIP 归档';
  }
  const cd = Buffer.allocUnsafe(cdSize);
  if (readAtSync(fd, cd, cdOff) < cdSize) return '检测到截断或损坏的 PyTorch ZIP 归档';
  let [off, entries, pkls, sawModel, sawOptim] = [0, 0, 0, false, false];
  while (off < cdSize && entries < MAX_ENTRIES) {
    if (off + 46 > cdSize || cd.readUInt32LE(off) !== 0x02014b50) return '检测到截断或损坏的 PyTorch ZIP 归档';
    entries += 1;
    const [method, compSz, uncompSz] = [cd.readUInt16LE(off + 10), cd.readUInt32LE(off + 20), cd.readUInt32LE(off + 24)];
    const [nLen, eLen, cLen, lOff] = [cd.readUInt16LE(off + 28), cd.readUInt16LE(off + 30), cd.readUInt16LE(off + 32), cd.readUInt32LE(off + 42)];
    const nextOff = off + 46 + nLen + eLen + cLen;
    if (nextOff > cdSize) return '检测到截断或损坏的 PyTorch ZIP 归档';
    const name = cd.subarray(off + 46, off + 46 + nLen).toString('utf8').toLowerCase();
    off = nextOff;
    const z64 = compSz === 0xffffffff || uncompSz === 0xffffffff || lOff === 0xffffffff;
    if (!z64 && (lOff + 30 > eocdOff || lOff + 30 + compSz > eocdOff)) return '检测到截断或损坏的 PyTorch ZIP 归档';
    if (entries === 1 && !z64) { const l0 = Buffer.allocUnsafe(4); if (readAtSync(fd, l0, lOff) < 4 || l0.readUInt32LE(0) !== 0x04034b50) return '检测到截断或损坏的 PyTorch ZIP 归档'; }
    if (sawModel || !name.endsWith('.pkl') || pkls >= 4 || (method !== 0 && method !== 8) || z64 || !compSz || compSz > MAX_PKL_C || uncompSz > MAX_PKL_R) continue;
    const lfh = Buffer.allocUnsafe(30);
    if (readAtSync(fd, lfh, lOff) < 30 || lfh.readUInt32LE(0) !== 0x04034b50) return '检测到截断或损坏的 PyTorch ZIP 归档';
    const dStart = lOff + 30 + lfh.readUInt16LE(26) + lfh.readUInt16LE(28);
    if (dStart + compSz > eocdOff) return '检测到截断或损坏的 PyTorch ZIP 归档';
    const comp = Buffer.allocUnsafe(compSz);
    if (readAtSync(fd, comp, dStart) < compSz) return '检测到截断或损坏的 PyTorch ZIP 归档';
    let raw: Buffer;
    try { raw = method === 0 ? comp : zlib.inflateRawSync(comp, { maxOutputLength: MAX_PKL_R }); } catch { return '检测到截断或损坏的 PyTorch ZIP 归档'; }
    pkls += 1;
    const txt = raw.toString('latin1');
    if (MODEL_PKL_RE.test(txt)) { sawModel = true; continue; }
    if ((/param_groups/i.test(txt) && OPTIM_PKL_RE.test(txt))
      || (/_last_lr/i.test(txt) && /base_lrs/i.test(txt) && /last_epoch/i.test(txt))
      || (/_?growth_factor/i.test(txt) && /_?backoff_factor/i.test(txt))) sawOptim = true;
  }
  if (entries === 0 || (entries < MAX_ENTRIES && (off !== cdSize || entries !== totalEntries))) return '检测到截断或损坏的 PyTorch ZIP 归档';
  return !sawModel && sawOptim ? '检测到纯优化器/训练状态 PyTorch 归档（无模型权重张量）' : null;
}

/** Sync structural + digest check exclusively for the sync TrainingWorkloadPort.verifyRelayCheckpoint hook. */
export function verifyCheckpointFileSync(candidate: SyncedCheckpointRecord): { ok: true; record: SyncedCheckpointRecord } | { ok: false; reason: string } {
  let fd: number | undefined;
  try {
    const lst = fs.lstatSync(candidate.localPath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size !== candidate.bytes) return { ok: false, reason: '检查点文件缺失、为链接或字节数不符' };
    fd = fs.openSync(candidate.localPath, 'r');
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.size !== BigInt(candidate.bytes)) return { ok: false, reason: '检查点文件状态已变化' };
    const ext = path.extname(candidate.fileName).toLowerCase();
    const structErr = ext === '.safetensors' ? checkSafetensorsSync(fd, st.size)
      : ext === '.pt' || ext === '.ckpt' ? checkPytorchZipSync(fd, candidate.bytes) : null;
    if (structErr) return { ok: false, reason: structErr };
    const [hash, buf] = [crypto.createHash('sha256'), Buffer.allocUnsafe(65_536)];
    let pos = 0;
    for (let n = fs.readSync(fd, buf, 0, buf.length, pos); n > 0; pos += n, n = fs.readSync(fd, buf, 0, buf.length, pos)) {
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
    const sha256 = hash.digest('hex').toLowerCase();
    return sha256 === candidate.sha256 ? { ok: true, record: candidate } : { ok: false, reason: `检查点 SHA-256 不一致（期望 ${candidate.sha256.slice(0, 12)}，实际 ${sha256.slice(0, 12)}）` };
  } catch (err) {
    return { ok: false, reason: `校验检查点文件失败：${err instanceof Error ? err.message : String(err)}` };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}
