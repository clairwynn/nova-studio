import { DEFAULT_HF_ENDPOINT, HF_MIRROR_ENDPOINT } from './types.js';

const SHELL_META_RE = /[;|&$`><\n\r'"\u0000-\u001f\u007f]/;
const URL_UNSAFE_RE = /[;|$`><\n\r'"\\\u0000-\u001f\u007f]/;
const WHITESPACE_RE = /\s/;
const REPO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const REVISION_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const SAFE_SEG_RE = /^[A-Za-z0-9._@+-]+$/;
const NUMERIC_HOST_RE = /^(?:\d+|0x[0-9a-f]+)$/i;

const BLOCKED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

const TOKEN_PATTERN_RE =
  /(?<![A-Za-z0-9_])(?:hf_[A-Za-z0-9_-]{4,}|ms_[A-Za-z0-9_-]{4,}|ghp_[A-Za-z0-9_-]{4,}|github_pat_[A-Za-z0-9_-]{4,}|sk-[A-Za-z0-9_-]{6,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9._-]{4,}|AKIA[0-9A-Z]{16})/g;

export class SourceValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourceValidationError';
  }
}

export function sanitizeSecretText(
  text: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  let out = text;
  for (const raw of secrets) {
    const token = raw?.trim();
    if (token && token.length >= 4) {
      out = out.split(token).join('[REDACTED]');
    }
  }
  return out
    .replace(/\b(Bearer|Basic)\s+[^\s,;'"`]+/gi, '$1 [REDACTED]')
    .replace(
      /([?&](?:token|api_?key|access_token|secret|auth|key|sig|signature|policy|key-pair-id|awsaccesskeyid|googleaccessid|x-(?:amz|goog)-(?:signature|credential|security-token))=)[^&\s#'"]+/gi,
      '$1[REDACTED]',
    )
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(TOKEN_PATTERN_RE, '[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
}

export function validateSafeToken(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new SourceValidationError(`${label}不能为空`);
  }
  if (SHELL_META_RE.test(trimmed) || WHITESPACE_RE.test(trimmed)) {
    throw new SourceValidationError(`${label}包含非法字符或命令注入风险`);
  }
  return trimmed;
}

export function validateSafeRelPath(relPath: string, label: string): string {
  const trimmed = relPath.trim();
  if (!trimmed) return '';
  if (SHELL_META_RE.test(trimmed) || trimmed.includes('\\')) {
    throw new SourceValidationError(`${label}包含非法字符`);
  }
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) {
    throw new SourceValidationError(`${label}必须为相对路径`);
  }
  const segs = trimmed.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('..') || !SAFE_SEG_RE.test(seg)) {
      throw new SourceValidationError(`${label}包含非法路径片段或路径穿越`);
    }
  }
  return segs.join('/');
}

function isBlockedIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && (b === 168 || b === 0)) return true;
  return false;
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.some((v) => !Number.isInteger(v) || v < 0 || v > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function parseIpv6(host: string): number[] | null {
  if (!host.includes(':')) return null;
  let norm = host.toLowerCase().split('%')[0] ?? '';
  const lastColon = norm.lastIndexOf(':');
  const tail = norm.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    norm = `${norm.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = norm.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const all = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  if (all.length !== 8 || all.some((s) => !/^[0-9a-f]{1,4}$/.test(s))) return null;
  return all.map((s) => Number.parseInt(s, 16));
}

export function isBlockedHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || BLOCKED_HOSTS.has(host) || NUMERIC_HOST_RE.test(host)) return true;
  if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  const v4 = parseIpv4(host);
  if (v4) return isBlockedIpv4(v4);

  const v6 = parseIpv6(host);
  if (!v6) return false;
  const h0 = v6[0]!;
  const zero6 = v6.slice(0, 6).every((n) => n === 0);
  if (zero6 && v6[6] === 0 && (v6[7] === 0 || v6[7] === 1)) return true;
  if ((h0 & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((h0 & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((h0 & 0xff00) === 0xff00) return true; // ff00::/8
  if (v6.slice(0, 5).every((n) => n === 0) && (v6[5] === 0xffff || v6[5] === 0)) {
    const hi = v6[6]!;
    const lo = v6[7]!;
    return isBlockedIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
  }
  return false;
}

function isUnsafePathSegment(seg: string): boolean {
  let current = seg;
  for (let i = 0; i < 2; i += 1) {
    if (
      current === '..' ||
      current.includes('..') ||
      current.includes('/') ||
      current.includes('\\') ||
      current.includes('\0')
    ) {
      return true;
    }
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      current = next;
    } catch {
      return true;
    }
  }
  return (
    current === '..' ||
    current.includes('..') ||
    current.includes('/') ||
    current.includes('\\') ||
    current.includes('\0')
  );
}

function extractRawUrlPath(cleanUrl: string): string {
  const schemeIdx = cleanUrl.indexOf('://');
  if (schemeIdx < 0) return cleanUrl.split(/[?#]/)[0] ?? '';
  const afterScheme = cleanUrl.slice(schemeIdx + 3);
  const pathStart = afterScheme.search(/[/?#]/);
  if (pathStart < 0 || afterScheme[pathStart] !== '/') return '';
  return afterScheme.slice(pathStart).split(/[?#]/)[0] ?? '';
}

function assertSafeUrlChars(clean: string, label: string): void {
  if (!clean) {
    throw new SourceValidationError(`${label}不能为空`);
  }
  if (WHITESPACE_RE.test(clean) || URL_UNSAFE_RE.test(clean)) {
    throw new SourceValidationError(`${label}包含非法字符或命令注入风险`);
  }
  const hashIdx = clean.indexOf('#');
  const withoutHash = hashIdx >= 0 ? clean.slice(0, hashIdx) : clean;
  const queryIdx = withoutHash.indexOf('?');
  const preQuery = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
  const hashPart = hashIdx >= 0 ? clean.slice(hashIdx) : '';
  if (SHELL_META_RE.test(preQuery) || SHELL_META_RE.test(hashPart)) {
    throw new SourceValidationError(`${label}包含非法字符或命令注入风险`);
  }
}

export function validateHttpUrl(rawUrl: string, label = 'URL', signedRedirect = false): URL {
  const clean = rawUrl.trim();
  assertSafeUrlChars(clean, label);
  let url: URL;
  try {
    url = new URL(clean);
  } catch {
    throw new SourceValidationError(`${label} 格式无效`);
  }
  if (url.protocol !== 'https:') throw new SourceValidationError(label+' 仅允许 HTTPS');
  if(!signedRedirect&&([...url.searchParams.keys()].some(key=>
    /^(?:token|api_?key|auth(?:orization)?|access_token|accesskey|secret|sig|signature|key|policy|x-(?:amz|goog)-(?:signature|credential|security-token))$/i.test(key))||
    /(?:hf_|ghp_|github_pat_)[a-z0-9_-]{6,}/i.test(decodeURIComponent(url.href))))
    throw new SourceValidationError('禁止在 URL 中携带 token 或密钥');
  if (url.username || url.password) {
    throw new SourceValidationError(`${label} 禁止内嵌用户名或密码凭据`);
  }
  if (isBlockedHostname(url.hostname)) {
    throw new SourceValidationError(`${label} 目标地址属于内网、回环或元数据受限网段，已拦截`);
  }
  const rawPath = extractRawUrlPath(clean);
  if (
    rawPath.split('/').some((seg) => seg && isUnsafePathSegment(seg)) ||
    url.pathname.split('/').some((seg) => seg && isUnsafePathSegment(seg))
  ) {
    throw new SourceValidationError(`${label} 包含非法路径穿越`);
  }
  return url;
}

export function validateRedirectLocation(rawLocation: string, baseUrl: URL): URL {
  const loc = rawLocation.trim();
  assertSafeUrlChars(loc, '重定向目标');
  if (loc.startsWith('//')) {
    throw new SourceValidationError('重定向目标禁止使用协议相对地址');
  }
  const rawPath = extractRawUrlPath(loc);
  if (rawPath.split('/').some((seg) => seg && isUnsafePathSegment(seg))) {
    throw new SourceValidationError('重定向目标包含非法路径穿越');
  }
  let resolved: URL;
  try {
    resolved = new URL(loc, baseUrl);
  } catch {
    throw new SourceValidationError('重定向目标格式无效');
  }
  return validateHttpUrl(resolved.toString(), '重定向目标', true);
}

export function resolveHfEndpoint(hfEndpoint?: string, preferMirror?: boolean): string {
  if (preferMirror) return HF_MIRROR_ENDPOINT;
  const candidate = hfEndpoint?.trim() || DEFAULT_HF_ENDPOINT;
  const parsed = validateHttpUrl(candidate, 'HuggingFace 端点');
  return `${parsed.protocol}//${parsed.host}`;
}

export function validateRepoId(raw: string, label: string): string {
  const clean = validateSafeToken(raw, label);
  if (clean.includes('..') || !REPO_ID_RE.test(clean)) {
    throw new SourceValidationError(`${label} 格式无效，应为 owner/repo`);
  }
  return clean;
}

export function validateRevision(raw?: string): string {
  const rev = raw?.trim() || 'main';
  if (
    SHELL_META_RE.test(rev) ||
    WHITESPACE_RE.test(rev) ||
    rev.includes('..') ||
    rev.startsWith('-') ||
    rev.startsWith('/') ||
    rev.endsWith('/') ||
    !REVISION_RE.test(rev)
  ) {
    throw new SourceValidationError('revision 包含非法字符或路径穿越');
  }
  return rev;
}

export function extractRepoFromUrl(url: URL, stripPrefix?: string): string {
  let segs = url.pathname.split('/').filter(Boolean);
  if (stripPrefix && segs[0] === stripPrefix) {
    segs = segs.slice(1);
  }
  if (segs.length < 2) {
    throw new SourceValidationError('仓库 URL 缺少 owner/repo 路径');
  }
  return validateRepoId(`${segs[0]}/${segs[1]}`, '仓库 ID');
}

export function isSafeFileSegment(seg: string): boolean {
  return Boolean(seg) && seg !== '.' && seg !== '..' && SAFE_SEG_RE.test(seg);
}
