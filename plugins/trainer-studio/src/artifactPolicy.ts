import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  buildBashSafetensorsCheckSnippet, MAX_SAFETENSORS_HEADER_BYTES, SAFETENSORS_DTYPE_BYTES,
  validateSafetensorsFile, type SafetensorsCheckResult, type SafetensorsErrorCode,
} from './safetensorsCheck.js';
export { buildBashSafetensorsCheckSnippet, MAX_SAFETENSORS_HEADER_BYTES, SAFETENSORS_DTYPE_BYTES, validateSafetensorsFile, type SafetensorsCheckResult, type SafetensorsErrorCode };

export const DELIVERABLE_WEIGHT_EXTS: ReadonlySet<string> = new Set(['.safetensors', '.ckpt', '.pt']);
export const INTERNAL_RESUME_FINGERPRINT_KEY = '__stelaxisResumeInputFingerprint';
export const NON_MODEL_BASENAME_HINT: readonly string[] = Object.freeze([
  'optimizer', 'optim', 'scheduler', 'lr_scheduler', 'scaler', 'grad_scaler', 'amp_scaler', 'rng_state', 'random_states',
  'trainer_state', 'training_state', 'train_state', 'optim_states', 'state', 'states', 'meta', 'metadata', 'args', 'training_args', 'config',
]);
export const EXCLUDED_ARTIFACT_DIR_NAMES: readonly string[] = Object.freeze([
  'optimizer_states', 'optimizer_state', 'optimizers', 'optimizer', 'optim_states', 'optim_state', 'trainer_state', 'trainer_states',
  'training_state', 'training_states', 'train_state', 'train_states', 'scheduler_state', 'scheduler_states', 'rng_state', 'rng_states',
  'random_states', 'random_state', 'resume_input', 'resume_inputs', 'resume', '.stelaxis_resume', 'samples', 'sample', 'sample_images',
  'preview', 'previews', 'logs', 'log', 'tb_logs', 'tensorboard', 'latent_cache', 'latents_cache', 'text_encoder_cache', 'cache', 'tmp', 'temp', '__pycache__', 'deepspeed', 'fsdp', 'states', 'state',
]);

// Factored POSIX ERE (compatible with Bash [[ =~ ]] and JS RegExp) for single-source TS/Bash parity.
export const BASH_EXCLUDED_DIR_ERE =
  '^(((optim(izer)?|train(er|ing)?|scheduler|rng|random|prng)_)?states?|optimizers?|optim|schedulers?'
  + '|(grad_|amp_)?scaler|resume(_inputs?)?|samples?|sample_images|previews?|logs?|tb_logs|tensorboard'
  + '|(latents?|text_encoder)_cache|cache|te?mp|__pycache__|deepspeed|fsdp)([._-]?[0-9]+)?$'
  + '|(^|[._-])((optim(izer)?|train(er|ing)?|rng|random)_states?|(grad|amp)_scaler'
  + '|latents?_cache|resume_input|tb_logs|tensorboard|__pycache__|deepspeed|fsdp)($|[._-])';

export const BASH_NON_MODEL_STEM_ERE =
  '^(optimizer|(lr_)?scheduler|(grad|amp)_scaler|(rng|random|prng|train(er|ing)?|accelerat(or|e)|dataloader|sampler|ema)_state'
  + '|train(ing)?_args|train(er|ing)_config|h(yper)?params)'
  + '|^(optim|scaler)($|[._-]|[0-9]|state)|^(states?|meta(data)?|args|configs?|rng)([._-]?[0-9]+)?$'
  + '|(^|[._-])(optim(izers?)?|lr_scheduler|schedulers?|(grad_|amp_)?scaler|(rng|random|prng)_states?[0-9]*'
  + '|(optim(izer)?|train(er|ing)?|accelerat(or|e)|dataloader|sampler|ema|checkpoint|step|epoch|lr|rank|grad|shard|amp)_states?'
  + '|model_states|train(ing)?_args|(zero_pp|mp|pp|dp)_rank[0-9]*|deepspeed|fsdp)($|[._-])'
  + '|(^|[._-])states?([._-]?[0-9]+)?$';

const [EXCLUDED_DIR_RE, NON_MODEL_STEM_RE] = [new RegExp(BASH_EXCLUDED_DIR_ERE, 'i'), new RegExp(BASH_NON_MODEL_STEM_ERE, 'i')];
const STRICT_INPUT_DIR_RE = /^(?:optimizer_states?|optim_states?|trainer_states?|training_states?|train_states?|rng_states?|random_states?|latents?_cache|deepspeed|fsdp)$/i;
const [TEMP_STEM_RE, SHA256_HEX_RE] = [/\.(?:tmp|part|partial|bak)$/i, /^[0-9a-f]{64}$/i];
const STEP_IN_NAME_RE = /(?:^|[_.-])(?:step|steps|iter)[_.-]?0*(\d+)(?=$|[_.-])/gi;
const STEP_OF_TOTAL_RE = /(?:^|[_.-])0*(\d+)[_.-]of[_.-]0*\d+\.(?:safetensors|ckpt|pt)$/i;
const NON_STEP_TRAILING_RE = /(?:^|[_.-])(?:seed|rank|dim|epoch|epochs|batch|res|lr|ver|version)[_.-]0*\d+\.(?:safetensors|ckpt|pt)$/i;
const TRAILING_NUM_RE = /(?:^|[_.-])0*(\d+)\.(?:safetensors|ckpt|pt)$/i;
const MODEL_PICKLE_KEY_RE =
  /(?:\.weight|_weight|\.bias|_bias|lora_a|lora_b|lora_down|lora_up|lora_te|lora_unet|model_state_dict|unet\.|transformer\.|diffusion_model\.|text_encoder\.|single_blocks|double_blocks|down_blocks|up_blocks|mid_block|to_q|to_k|to_v|to_out|conv_in|conv_out|proj_in|proj_out|time_embed|adapter_model|pytorch_lora)/i;
const OPTIM_PICKLE_EXTRA_RE = /(?:exp_avg|exp_avg_sq|momentum_buffer|weight_decay|amsgrad|square_avg|grad_avg|betas(?:$|[^a-zA-Z0-9_]|[qr])|state(?:$|[^a-zA-Z0-9_]|[qr]))/i;
const [HASH_CHUNK_BYTES, MAX_ZIP_CD_BYTES, MAX_ZIP_ENTRIES, MAX_PKL_COMP_BYTES, MAX_PKL_RAW_BYTES] = [65_536, 512 * 1024, 2048, 512 * 1024, 1024 * 1024];
const [CORRUPT_ARCHIVE_REASON, PURE_OPTIMIZER_REASON] = ['检测到截断或损坏的 PyTorch ZIP 归档', '检测到纯优化器/训练状态 PyTorch 归档（无模型权重张量）'];

export interface WeightFingerprint { size: number; sha256: string; baseName: string; remoteRelPath?: string; }
export type ResumeInputFingerprint = WeightFingerprint;
export type ArtifactKind = 'model_weight' | 'invalid_path' | 'non_model_ext' | 'excluded_dir' | 'non_model_state' | 'optimizer_archive' | 'corrupt_safetensors' | 'corrupt_archive';
export interface ArtifactClassification { ok: boolean; kind: ArtifactKind; reason?: string; }
type PytorchZipInspection = { status: 'not_zip' | 'ok' | 'pure_optimizer' | 'corrupt'; reason?: string };

export const normalizeArtifactRelPath = (filePath: string): string => filePath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
export const isExcludedArtifactDirName = (dirName: string): boolean => { const clean = dirName.trim().toLowerCase(); return !clean || clean.startsWith('.') || EXCLUDED_DIR_RE.test(clean); };

export function isNonModelStateFileName(fileName: string): boolean {
  const base = path.posix.basename(normalizeArtifactRelPath(fileName));
  if (!base || base.startsWith('.')) return true;
  const ext = path.posix.extname(base).toLowerCase();
  if (!DELIVERABLE_WEIGHT_EXTS.has(ext)) return true;
  const stem = base.slice(0, base.length - ext.length).toLowerCase();
  return !stem || TEMP_STEM_RE.test(stem) || NON_MODEL_STEM_RE.test(stem);
}

export function buildBashArtifactFilterSnippet(): string {
  return [
    "_A='optim(izer)?|train(er|ing)?';_B='rng|random|prng';_C='accelerat(or|e)|dataloader|sampler|ema';_D='tb_logs|tensorboard|__pycache__|deepspeed|fsdp';_N='([._-]?[0-9]+)?$';_P='(^|[._-])';_Q='($|[._-])'",
    '_NED="^((($_A|scheduler|$_B)_)?states?|optim(izers?)?|schedulers?|(grad_|amp_)?scaler|resume(_inputs?)?|samples?|sample_images|previews?|logs?|$_D|(latents?|text_encoder)_cache|cache|te?mp)$_N|$_P(($_A|rng|random)_states?|(grad|amp)_scaler|latents?_cache|resume_input|$_D)$_Q"',
    '_NMS="^(optimizer|(lr_)?scheduler|(grad|amp)_scaler|($_B|train(er|ing)?|$_C)_state|train(ing)?_args|train(er|ing)_config|h(yper)?params)|^(optim|scaler)(\\$|[._-]|[0-9]|state)|^(states?|meta(data)?|args|configs?|rng)$_N|$_P(optim(izers?)?|lr_scheduler|schedulers?|(grad_|amp_)?scaler|($_B)_states?[0-9]*|($_A|$_C|checkpoint|step|epoch|lr|rank|grad|shard|amp)_states?|model_states|train(ing)?_args|(zero_pp|mp|pp|dp)_rank[0-9]*|deepspeed|fsdp)$_Q|${_P}states?$_N"',
    'stelaxis_is_model_rel(){',
    'local l=${1,,} b s g _d;l=${l#./}',
    'case /$l/ in *//*|*/../*|*/./*)return 1;;esac',
    'b=${l##*/};case $b in ""|.*)return 1;;*.safetensors|*.ckpt|*.pt)s=${b%.*};;*)return 1;;esac',
    'if [[ ! $s || $s =~ $_NMS|\\.(tmp|part(ial)?|bak)$ ]];then return 1;fi',
    'if [[ $l == */* ]];then IFS=/ read -ra _d<<<"${l%/*}";for g in "${_d[@]}";do if [[ -z $g||$g == .*||$g =~ $_NED ]];then return 1;fi;done;fi',
    'return 0;}',
  ].join('\n');
}

export function parseWeightStep(filePath: string): number | undefined {
  const base = path.posix.basename(normalizeArtifactRelPath(filePath));
  let raw: string | undefined;
  for (const m of base.matchAll(STEP_IN_NAME_RE)) { if (m[1]) raw = m[1]; }
  raw ??= base.match(STEP_OF_TOTAL_RE)?.[1] ?? (NON_STEP_TRAILING_RE.test(base) ? undefined : base.match(TRAILING_NUM_RE)?.[1]);
  const n = raw ? Number(raw) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

const corruptZip = (): PytorchZipInspection => ({ status: 'corrupt', reason: CORRUPT_ARCHIVE_REASON });

async function readAt(fh: fs.promises.FileHandle, buf: Buffer, pos: number): Promise<number> {
  let total = 0;
  while (total < buf.length) {
    const { bytesRead } = await fh.read(buf, total, buf.length - total, pos + total);
    if (bytesRead <= 0) break;
    total += bytesRead;
  }
  return total;
}

function inflateRawBounded(comp: Buffer, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const inflater = zlib.createInflateRaw({ maxOutputLength: maxBytes }), chunks: Buffer[] = [];
    let [total, settled] = [0, false];
    const done = (err: Error | null): void => {
      if (settled) return;
      settled = true;
      if (err) { inflater.destroy(); reject(err); } else resolve(Buffer.concat(chunks, total));
    };
    inflater.on('data', (chunk: Buffer) => { total += chunk.length; if (total > maxBytes) { done(new Error('zip_entry_too_large')); return; } chunks.push(chunk); });
    inflater.on('error', (err) => done(err instanceof Error ? err : new Error(String(err))));
    inflater.on('end', () => done(null));
    inflater.end(comp);
  });
}

export async function inspectPytorchZip(fullPath: string): Promise<PytorchZipInspection> {
  let fh: fs.promises.FileHandle | undefined;
  try {
    const lst = await fs.promises.lstat(fullPath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size < 4) return { status: 'not_zip' };
    fh = await fs.promises.open(fullPath, 'r');
    const st = await fh.stat();
    if (!st.isFile() || st.size < 4) return { status: 'not_zip' };
    const magic = Buffer.allocUnsafe(4);
    if (await readAt(fh, magic, 0) < 4 || magic.readUInt32LE(0) !== 0x04034b50) return { status: 'not_zip' };
    if (st.size < 22) return corruptZip();
    const tailLen = Math.min(st.size, 65_557);
    const [tailStart, tail] = [st.size - tailLen, Buffer.allocUnsafe(tailLen)];
    if (await readAt(fh, tail, tailStart) < 22) return corruptZip();
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tailLen) { eocd = i; break; }
    }
    if (eocd < 0) return corruptZip();
    const [eocdOff, totalEntries, cdSize, cdOffset] = [tailStart + eocd, tail.readUInt16LE(eocd + 10), tail.readUInt32LE(eocd + 12), tail.readUInt32LE(eocd + 16)];
    if (cdSize === 0xffffffff || cdOffset === 0xffffffff || totalEntries === 0xffff) {
      return eocd >= 20 && tail.readUInt32LE(eocd - 20) === 0x07064b50 ? { status: 'ok' } : corruptZip();
    }
    if (cdSize < 46 || totalEntries === 0 || cdOffset + cdSize > eocdOff) return corruptZip();
    if (cdSize > MAX_ZIP_CD_BYTES) {
      const probe = Buffer.allocUnsafe(4);
      return await readAt(fh, probe, cdOffset) === 4 && probe.readUInt32LE(0) === 0x02014b50 ? { status: 'ok' } : corruptZip();
    }
    const cd = Buffer.allocUnsafe(cdSize);
    if (await readAt(fh, cd, cdOffset) < cdSize) return corruptZip();

    let [off, entries, inspectedPkl, sawModel, sawOptimizer] = [0, 0, 0, false, false];
    while (off < cdSize && entries < MAX_ZIP_ENTRIES) {
      if (off + 46 > cdSize || cd.readUInt32LE(off) !== 0x02014b50) return corruptZip();
      entries += 1;
      const [method, compSize, uncompSize] = [cd.readUInt16LE(off + 10), cd.readUInt32LE(off + 20), cd.readUInt32LE(off + 24)];
      const [nameLen, extraLen, commentLen, localOff] = [cd.readUInt16LE(off + 28), cd.readUInt16LE(off + 30), cd.readUInt16LE(off + 32), cd.readUInt32LE(off + 42)];
      const [nameEnd, nextOff] = [off + 46 + nameLen, off + 46 + nameLen + extraLen + commentLen];
      if (nextOff > cdSize) return corruptZip();
      const entryName = cd.subarray(off + 46, nameEnd).toString('utf8').toLowerCase();
      off = nextOff;
      const z64 = compSize === 0xffffffff || uncompSize === 0xffffffff || localOff === 0xffffffff;
      if (!z64 && (localOff + 30 > eocdOff || localOff + 30 + compSize > eocdOff)) return corruptZip();
      if (entries === 1 && !z64) { const lfh0 = Buffer.allocUnsafe(4); if (await readAt(fh, lfh0, localOff) < 4 || lfh0.readUInt32LE(0) !== 0x04034b50) return corruptZip(); }
      if (sawModel || !entryName.endsWith('.pkl') || inspectedPkl >= 4 || (method !== 0 && method !== 8) || z64) continue;
      if (compSize === 0 || compSize > MAX_PKL_COMP_BYTES || uncompSize > MAX_PKL_RAW_BYTES) continue;
      const lfh = Buffer.allocUnsafe(30);
      if (await readAt(fh, lfh, localOff) < 30 || lfh.readUInt32LE(0) !== 0x04034b50) return corruptZip();
      const dataStart = localOff + 30 + lfh.readUInt16LE(26) + lfh.readUInt16LE(28);
      if (dataStart + compSize > eocdOff) return corruptZip();
      const comp = Buffer.allocUnsafe(compSize);
      if (await readAt(fh, comp, dataStart) < compSize) return corruptZip();
      let raw: Buffer;
      try { raw = method === 0 ? comp : await inflateRawBounded(comp, MAX_PKL_RAW_BYTES); } catch { return corruptZip(); }
      inspectedPkl += 1;
      const text = raw.toString('latin1');
      if (MODEL_PICKLE_KEY_RE.test(text)) { sawModel = true; continue; }
      if ((/param_groups/i.test(text) && OPTIM_PICKLE_EXTRA_RE.test(text))
        || (/_last_lr/i.test(text) && /base_lrs/i.test(text) && /last_epoch/i.test(text))
        || (/_?growth_factor/i.test(text) && /_?backoff_factor/i.test(text))) sawOptimizer = true;
    }
    if (entries === 0 || (entries < MAX_ZIP_ENTRIES && (off !== cdSize || entries !== totalEntries))) return corruptZip();
    return !sawModel && sawOptimizer ? { status: 'pure_optimizer', reason: PURE_OPTIMIZER_REASON } : { status: 'ok' };
  } catch { return { status: 'not_zip' }; } finally {
    if (fh) { try { await fh.close(); } catch { /* ignore */ } }
  }
}

export async function inspectPytorchZipForPureOptimizer(fullPath: string): Promise<{ isPureOptimizer: boolean; reason?: string }> {
  const res = await inspectPytorchZip(fullPath);
  return res.status === 'pure_optimizer' ? { isPureOptimizer: true, reason: res.reason } : { isPureOptimizer: false };
}
export function classifyArtifactPath(relOrPath: string, opts?: { isAbsoluteInput?: boolean }): ArtifactClassification {
  if (!relOrPath || relOrPath.includes('\0')) return { ok: false, kind: 'invalid_path', reason: '文件路径非法' };
  const [norm, allowAbs] = [normalizeArtifactRelPath(relOrPath), opts?.isAbsoluteInput === true];
  const segments = norm.split('/').filter(Boolean);
  if (segments.length === 0 || (!allowAbs && (norm.startsWith('/') || /^[a-zA-Z]:\//.test(norm) || segments.includes('..')))) return { ok: false, kind: 'invalid_path', reason: '产物相对路径不合法或越界' };
  const [base, dirSegments] = [segments[segments.length - 1]!, segments.slice(0, -1)];
  if (!allowAbs) { for (const seg of dirSegments) if (isExcludedArtifactDirName(seg)) return { ok: false, kind: 'excluded_dir', reason: `位于非交付目录：${seg}` }; }
  else { const parent = dirSegments[dirSegments.length - 1]; if (parent && STRICT_INPUT_DIR_RE.test(parent)) return { ok: false, kind: 'excluded_dir', reason: `位于训练状态目录：${parent}` }; }
  const ext = path.posix.extname(base).toLowerCase();
  if (!DELIVERABLE_WEIGHT_EXTS.has(ext)) return { ok: false, kind: 'non_model_ext', reason: `非模型权重后缀：${ext || '(无后缀)'}` };
  if (isNonModelStateFileName(base)) return { ok: false, kind: 'non_model_state', reason: `非模型训练状态或临时文件：${base}` };
  return { ok: true, kind: 'model_weight' };
}
export async function classifyArtifactFile(relOrPath: string, opts: { fullPath: string; isAbsoluteInput?: boolean }): Promise<ArtifactClassification> {
  const pathRes = classifyArtifactPath(relOrPath, { isAbsoluteInput: opts.isAbsoluteInput });
  if (!pathRes.ok) return pathRes;
  const ext = path.posix.extname(path.posix.basename(normalizeArtifactRelPath(relOrPath))).toLowerCase();
  if (ext === '.safetensors') { const st = await validateSafetensorsFile(opts.fullPath); if (!st.ok) return { ok: false, kind: 'corrupt_safetensors', reason: st.reason }; }
  if (ext === '.pt' || ext === '.ckpt') {
    const z = await inspectPytorchZip(opts.fullPath);
    if (z.status === 'corrupt') return { ok: false, kind: 'corrupt_archive', reason: z.reason ?? CORRUPT_ARCHIVE_REASON };
    if (z.status === 'pure_optimizer') return { ok: false, kind: 'optimizer_archive', reason: z.reason };
  }
  return { ok: true, kind: 'model_weight' };
}
export const isDeliverableModelWeight = (relOrPath: string): boolean => classifyArtifactPath(relOrPath).ok;
export async function computeFileSha256(fullPath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(fullPath, { highWaterMark: HASH_CHUNK_BYTES })) hash.update(chunk);
  return hash.digest('hex');
}

export async function computeWeightFingerprint(fullPath: string, remoteRelPath?: string): Promise<WeightFingerprint | null> {
  if (!fullPath || fullPath.includes('\0')) return null;
  try {
    const lst = await fs.promises.lstat(fullPath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0) return null;
    const rel = remoteRelPath ? normalizeArtifactRelPath(remoteRelPath) : undefined;
    return { size: lst.size, sha256: await computeFileSha256(fullPath), baseName: path.basename(fullPath), ...(rel ? { remoteRelPath: rel } : {}) };
  } catch { return null; }
}

export function isValidWeightFingerprint(value: unknown): value is WeightFingerprint {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return typeof r.size === 'number' && Number.isSafeInteger(r.size) && r.size > 0
    && typeof r.sha256 === 'string' && SHA256_HEX_RE.test(r.sha256)
    && typeof r.baseName === 'string' && r.baseName.trim().length > 0
    && (r.remoteRelPath === undefined || typeof r.remoteRelPath === 'string');
}

const normalizeFp = (fp: WeightFingerprint): WeightFingerprint => ({
  size: fp.size, sha256: fp.sha256.toLowerCase(), baseName: fp.baseName.trim(),
  ...(fp.remoteRelPath ? { remoteRelPath: normalizeArtifactRelPath(fp.remoteRelPath) } : {}),
});

export async function resolveResumeInputFingerprint(run: { config?: Record<string, unknown> } | null | undefined, ctrlFp?: WeightFingerprint | null): Promise<WeightFingerprint | null> {
  if (isValidWeightFingerprint(ctrlFp)) return normalizeFp(ctrlFp);
  const cfg = run?.config && typeof run.config === 'object' && !Array.isArray(run.config) ? run.config : undefined;
  if (!cfg) return null;
  if (isValidWeightFingerprint(cfg[INTERNAL_RESUME_FINGERPRINT_KEY])) return normalizeFp(cfg[INTERNAL_RESUME_FINGERPRINT_KEY]);
  if (isValidWeightFingerprint(cfg.resumeInputFingerprint)) return normalizeFp(cfg.resumeInputFingerprint);
  const extra = cfg.extraConfig && typeof cfg.extraConfig === 'object' && !Array.isArray(cfg.extraConfig) ? (cfg.extraConfig as Record<string, unknown>) : undefined;
  const rawPath = typeof cfg.resumeCheckpointPath === 'string' && cfg.resumeCheckpointPath.trim() ? cfg.resumeCheckpointPath.trim()
    : typeof extra?.resumeCheckpointPath === 'string' ? extra.resumeCheckpointPath.trim() : '';
  return rawPath ? computeWeightFingerprint(rawPath) : null;
}

export function isUnchangedResumeInput(candidate: { size?: number; sha256?: string }, resumeFp?: WeightFingerprint | null): boolean {
  if (!isValidWeightFingerprint(resumeFp) || typeof candidate.sha256 !== 'string' || !SHA256_HEX_RE.test(candidate.sha256)) return false;
  return (candidate.size === undefined || candidate.size === resumeFp.size) && candidate.sha256.toLowerCase() === resumeFp.sha256.toLowerCase();
}

export async function isUnchangedResumeInputFile(candidate: { size?: number; sha256?: string; fullPath?: string }, resumeFp?: WeightFingerprint | null): Promise<boolean> {
  if (!isValidWeightFingerprint(resumeFp)) return false;
  if (typeof candidate.sha256 === 'string' && SHA256_HEX_RE.test(candidate.sha256)) return isUnchangedResumeInput(candidate, resumeFp);
  if (!candidate.fullPath) return false;
  try {
    const lst = await fs.promises.lstat(candidate.fullPath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size !== resumeFp.size) return false;
    return (await computeFileSha256(candidate.fullPath)).toLowerCase() === resumeFp.sha256.toLowerCase();
  } catch { return false; }
}

export function isResumeInputSameBaseName(relPath: string, resumeFp?: WeightFingerprint | null): boolean {
  if (!isValidWeightFingerprint(resumeFp)) return false;
  const base = path.posix.basename(normalizeArtifactRelPath(relPath)).toLowerCase();
  return Boolean(base) && base === resumeFp.baseName.trim().toLowerCase();
}

export async function validateResumeCheckpointFile(fullPath: string): Promise<{ ok: true; fingerprint: WeightFingerprint } | { ok: false; error: string }> {
  const fp = await computeWeightFingerprint(fullPath);
  if (!fp) return { ok: false, error: `找不到有效且非空的断点续训检查点文件：${fullPath}` };
  const cls = await classifyArtifactFile(fullPath, { fullPath, isAbsoluteInput: true });
  if (!cls.ok) return { ok: false, error: `断点续训文件不是合法模型权重（${cls.reason || cls.kind}）：${fullPath}` };
  return { ok: true, fingerprint: fp };
}
