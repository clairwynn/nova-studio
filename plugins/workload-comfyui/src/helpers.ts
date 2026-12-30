import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { validateForwardPort } from './portProbe.js';

export { validateForwardPort };

const SHELL_META_RE = /[\x00-\x1f\x7f;|&`$()<>'"*?{}[\]!]/;
const SHELL_META_QUERY_URL_RE = /[\x00-\x1f\x7f;|`$()<>'"*{}[\]!#]/;
const GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const NODE_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function validateGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    !GIT_REF_RE.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    trimmed.includes('//') ||
    trimmed.endsWith('.lock') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.')
  ) {
    throw new Error(`非法的 Git 引用（分支/标签/Commit）：${ref}`);
  }
  for (const seg of trimmed.split('/')) {
    if (!seg || seg === '.' || seg.startsWith('.') || seg.startsWith('-') || seg.endsWith('.lock')) {
      throw new Error(`非法的 Git 引用段：${ref}`);
    }
  }
  return trimmed;
}

export function validateSafeNodeDirName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || !NODE_DIR_RE.test(trimmed) || trimmed.includes('..') || trimmed.startsWith('-') || trimmed.startsWith('.')) {
    throw new Error(`非法的自定义节点目录名：${name}`);
  }
  return trimmed;
}

export function validateIdempotencyKey(key: string): string {
  const trimmed = key.trim();
  if (!IDEMPOTENCY_KEY_RE.test(trimmed)) {
    throw new Error('无效的 idempotencyKey（仅允许 1~64 位字母、数字与 . _ : -）');
  }
  return trimmed;
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  if (!h) return true;
  const unbracketed = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
  if (
    unbracketed === 'localhost' ||
    unbracketed.endsWith('.localhost') ||
    unbracketed.endsWith('.local') ||
    unbracketed.endsWith('.internal') ||
    unbracketed.endsWith('.home.arpa') ||
    unbracketed === 'metadata.google.internal'
  ) {
    return true;
  }
  const ipVer = net.isIP(unbracketed);
  if (ipVer === 4) return isBlockedIpv4(unbracketed);
  if (ipVer === 6 || unbracketed.includes(':')) return true;
  // Block single-integer / octal / hex IP obfuscations (e.g. 2130706433, 0x7f000001, 0177.0.0.1, 127.1)
  const labels = unbracketed.split('.');
  if (labels.length < 2) return true;
  if (labels.every((l) => /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(l))) return true;
  if (labels.some((l) => !HOST_LABEL_RE.test(l))) return true;
  return false;
}

export function validateHttpsRepoUrl(rawUrl: string, opts?: { allowQuery?: boolean }): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new Error('仓库地址不能为空且长度不可超过 512 字符');
  }
  const metaRe = opts?.allowQuery ? SHELL_META_QUERY_URL_RE : SHELL_META_RE;
  if (/\s/.test(trimmed) || trimmed.includes('\\') || metaRe.test(trimmed)) {
    throw new Error(`仓库地址包含非法空白或危险元字符：${rawUrl}`);
  }
  if (trimmed.includes('..') || /%2e/i.test(trimmed)) {
    throw new Error(`仓库地址包含非法路径穿越片段：${rawUrl}`);
  }
  if (!opts?.allowQuery && (trimmed.includes('?') || trimmed.includes('#'))) {
    throw new Error(`仓库地址不允许携带查询参数或片段：${rawUrl}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的仓库 URL：${rawUrl}`);
  }
  if (opts?.allowQuery && SHELL_META_RE.test(parsed.pathname)) {
    throw new Error(`仓库地址包含非法空白或危险元字符：${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`仅允许 https:// 协议地址：${rawUrl}`);
  }
  if (parsed.username || parsed.password || trimmed.includes('@')) {
    throw new Error(`仓库地址不允许嵌入认证凭据：${rawUrl}`);
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error(`禁止使用本地、私网或非法主机地址：${parsed.hostname}`);
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error(`仅允许标准 HTTPS 443 端口：${rawUrl}`);
  }
  const pathname = parsed.pathname;
  if (!pathname || pathname === '/' || pathname.includes('..') || pathname.startsWith('/-')) {
    throw new Error(`仓库路径不合法：${rawUrl}`);
  }
  return parsed.toString();
}

/**
 * Preserves relative subfolder hierarchy under `/content/ComfyUI/models/loras/stelaxis/`
 * so LoRAs from different training jobs with identical filenames never overwrite each other.
 * Rejects path traversal (`..`), absolute paths, NUL bytes, shell metachars, and leading `-` segments.
 */
export function buildRemoteLoraPath(relPath: string): string {
  if (!relPath || relPath.includes('\0') || SHELL_META_RE.test(relPath)) {
    throw new Error(`非法 LoRA 相对路径：${relPath}`);
  }
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`LoRA 路径不允许为绝对路径：${relPath}`);
  }
  const rawParts = normalized.split('/').filter((s) => s && s !== '.');
  if (rawParts.length === 0) {
    throw new Error(`非法 LoRA 相对路径：${relPath}`);
  }
  const safeParts: string[] = [];
  for (const seg of rawParts) {
    if (seg === '..' || seg.startsWith('-') || seg.startsWith('.')) {
      throw new Error(`LoRA 相对路径包含越权或非法段：${relPath}`);
    }
    const clean = seg.replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_');
    if (!clean || clean === '.' || clean === '..' || clean.startsWith('-') || clean.startsWith('.')) {
      throw new Error(`非法 LoRA 相对路径段：${relPath}`);
    }
    safeParts.push(clean);
  }
  return path.posix.join('/content/ComfyUI/models/loras/stelaxis', ...safeParts);
}

export function decodeStrictUtf8NoBom(raw: Uint8Array): string {
  if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    throw new Error('文件包含禁止的 UTF-8 BOM');
  }
  const text = STRICT_UTF8_DECODER.decode(raw);
  if (text.startsWith('\uFEFF')) {
    throw new Error('文件包含禁止的 UTF-8 BOM');
  }
  return text;
}

export function readJsonStrictUtf8(filePath: string): unknown {
  const raw = fs.readFileSync(filePath);
  const text = decodeStrictUtf8NoBom(raw);
  return JSON.parse(text) as unknown;
}

export function writeJsonAtomicUtf8(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const content = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, Buffer.from(content, 'utf8'),{flag:'wx',mode:0o600,flush:true});
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Reserved extension point for future v2.1 asset provisioners (cloud base models, custom nodes, output pull-back).
 */
export interface ComfyAssetProvisionerHook {
  readonly id: string;
  runBeforeStart?(ctx: { runId: string; execRemote: (script: string) => Promise<void> }): Promise<void>;
}
