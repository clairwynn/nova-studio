import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { ModelPackSource, ResourceReference } from '@stelaxis/plugin-sdk';
import { safePath, safeSource } from '../config/fields.js';

export const MAX_PACK_BYTES = 100 * 1024 * 1024;
export const MAX_PACK_ENTRIES = 4096;
export const MAX_MANIFEST_BYTES = 1024 * 1024;
export const ORIGIN = '.stelaxis-source.json';
export const BUILTIN_IDS = ['moss_image', 'krea2', 'anima'] as const;
const reserved = /^(?:con|nul|prn|aux|conin\$|conout\$|com[1-9]|lpt[1-9])(?:\.|$)/i;
const jsonKeys = new Set(['__proto__', 'constructor', 'prototype']);

export class PackError extends Error {
  constructor(
    readonly code: string, message: string, readonly statusCode = 400,
    readonly references?: ResourceReference[],
  ) {
    super(message);
    this.name = 'PackError';
  }
}

export function rejectPath(): never {
  throw new PackError('PACK_PATH_INVALID', '模型包内含不安全或重复的路径');
}

export function rejectSize(): never {
  throw new PackError('PACK_SIZE_LIMIT', '模型包超过 100 MiB 或条目数超出限制', 413);
}

export const PackIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/u)
  .refine((id) => !reserved.test(id) && !jsonKeys.has(id));

export function requirePackId(raw: string): string {
  const parsed = PackIdSchema.safeParse(raw);
  if (!parsed.success) throw new PackError('PACK_ID_INVALID', '模型包标识无效');
  return parsed.data;
}

export function isSafeRelative(file: string): boolean {
  if (!file || file.length > 512 || /[\\:\u0000-\u001f\u007f<>|*?"%]/u.test(file)) return false;
  const segments = file.split('/');
  return segments.length <= 32 && segments.every((name) => {
    const clean = name.normalize('NFKC');
    return Boolean(name) && clean.length <= 180 && !clean.startsWith('.') && !/[. ]$/.test(clean) &&
      !/[\\/:\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff<>|*?"%]/u.test(clean) &&
      !reserved.test(clean) && !jsonKeys.has(clean.toLowerCase());
  });
}

export function verifyGitRef(ref: string): boolean {
  return /^[a-zA-Z0-9_][a-zA-Z0-9._/-]{0,199}$/.test(ref) && !ref.includes('..') &&
    ref.split('/').every((p) => p && !p.startsWith('.') && !p.endsWith('.') && !p.endsWith('.lock'));
}

export function verifiedGitUrl(raw: string): string {
  const fail = () => { throw new PackError('PACK_GIT_INVALID', '需要不含凭据的公开 HTTPS Git 仓库地址'); };
  if (raw.length > 2048 || !/^https:\/\//i.test(raw) || !safeSource(raw) || /[?#%\s@]/.test(raw)) return fail();
  const url = new URL(raw);
  if (url.port || !/^\/[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)+\/?$/.test(url.pathname)) return fail();
  return url.origin + url.pathname.replace(/\/$/, '').replace(/\.git$/i, '');
}

export function parsePackSource(raw: unknown): ModelPackSource {
  const parsed = z.object({
    kind: z.enum(['local_dir', 'zip', 'git']), pathOrUrl: z.string().min(1).max(32767),
    ref: z.string().refine(verifyGitRef).optional(),
  }).strict().safeParse(raw);
  if (!parsed.success) throw new PackError('PACK_SOURCE_INVALID', '无法识别模型包来源');
  const source = parsed.data;
  if (source.kind === 'git') return { ...source, pathOrUrl: verifiedGitUrl(source.pathOrUrl) };
  if (source.ref !== undefined || !path.isAbsolute(source.pathOrUrl) || !safePath(source.pathOrUrl) ||
      /^[/\\]{2}/.test(source.pathOrUrl) || /:/.test(source.pathOrUrl.replace(/^[A-Za-z]:/, ''))) rejectPath();
  return source;
}

export function checkedText(bytes: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new PackError('PACK_TEXT_INVALID', '模型包文本必须采用 UTF-8'); }
}

export const sha256 = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Validate the exact spelling of both files and implied directories before extraction. */
export class PortablePaths {
  private readonly actual = new Set<string>();
  private readonly paths = new Map<string, { file: string; directory: boolean }>();
  private total = 0;

  add(file: string, directory: boolean, size: number): void {
    if (!isSafeRelative(file) || this.actual.has(file)) rejectPath();
    this.actual.add(file);
    if (!Number.isSafeInteger(size) || size < 0 || (directory && size !== 0) ||
        this.actual.size > MAX_PACK_ENTRIES || (this.total += size) > MAX_PACK_BYTES) rejectSize();
    const segments = file.split('/');
    for (let i = 0; i < segments.length; i++) {
      const entry = segments.slice(0, i + 1).join('/');
      const key = entry.normalize('NFKC').toLowerCase();
      const folder = i + 1 < segments.length || directory;
      const prior = this.paths.get(key);
      if (prior && (prior.file !== entry || prior.directory !== folder)) rejectPath();
      if (!prior) this.paths.set(key, { file: entry, directory: folder });
      if (this.paths.size > MAX_PACK_ENTRIES) rejectSize();
    }
  }
}
