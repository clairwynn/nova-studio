import path from 'node:path';
import { normalizeArtifactRelPath } from './artifactPolicy.js';

const SAMPLE_EXTS: ReadonlySet<string> = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const SAMPLE_EXCLUDED_DIR_RE = /^(?:tmp|temp|cache|__pycache__|optimizer_states?|optim_states?|trainer_states?|training_states?|train_states?|rng_states?|random_states?|resume_inputs?|deepspeed|fsdp)$/i;
export const SMOKE_ERE = '^\\.?stelaxis[._-]?smoke|(^|[._-])(\\.?stelaxis[._-]?)?smoke([0-9]+|test|probe|out|output|run|dir|tmp|stage|check|ckpt|checkpoint|weight|artifact|artifacts|step[0-9]*|1step|preview)?($|[._-])';
const SMOKE_SEG_RE = new RegExp(SMOKE_ERE, 'i');
export const FORBIDDEN_STAGE_RE = /^(?:\.archive-manifest\.json|\.chunks|\.stelaxis-(?:archive|delivery)-stage-.*)$/i;

export function isSmokeArtifactPath(relPath: string): boolean {
  const segs = normalizeArtifactRelPath(relPath).split('/').filter(Boolean);
  return segs.some((seg, i) => { const ext = i === segs.length - 1 ? path.posix.extname(seg) : '', stem = ext ? seg.slice(0, seg.length - ext.length) : seg; return SMOKE_SEG_RE.test(seg) || (stem.length > 0 && SMOKE_SEG_RE.test(stem)); });
}
export function sanitizeDeliveryRelPath(raw: string): string | null {
  if (!raw || /[\0\r\n]/.test(raw)) return null;
  const norm = normalizeArtifactRelPath(raw), segs = norm.split('/');
  return !norm || norm.startsWith('/') || /^[a-zA-Z]:/.test(norm) || segs.some((s) => !s || s === '.' || s === '..' || FORBIDDEN_STAGE_RE.test(s)) ? null : segs.join('/');
}
export function isAllowedSampleRelPath(rel: string): boolean {
  const segs = rel.split('/'), base = segs[segs.length - 1] ?? '', ext = path.posix.extname(base).toLowerCase();
  return !isSmokeArtifactPath(rel) && SAMPLE_EXTS.has(ext) && !base.startsWith('.') && base.length > ext.length && !segs.slice(0, -1).some((d) => d.startsWith('.') || SAMPLE_EXCLUDED_DIR_RE.test(d)) && !/\.(?:tmp|part|partial|bak)$/i.test(base.slice(0, base.length - ext.length));
}
