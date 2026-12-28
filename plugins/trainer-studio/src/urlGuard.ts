import net from 'node:net';
import type { ModelAssetSource } from '@stelaxis/plugin-sdk';

const SHELL_UNSAFE_RE = /[\s\u0000-\u001f\u007f'"`\\;$|&<>()]/;
const ENCODED_CTL_RE = /%(?:00|0a|0d)/i;
const SAFE_REPO_ID_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SAFE_CIVITAI_ID_RE = /^(?:[0-9]{1,20}|urn:air:[A-Za-z0-9._:-]{1,128})$/;
const SAFE_REVISION_RE = /^[A-Za-z0-9._/-]{1,128}$/;

const BLOCKED_EXACT_HOSTS = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'host.docker.internal',
  'gateway.docker.internal',
]);
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.localdomain'];

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = [parts[0]!, parts[1]!, parts[2]!];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function expandIpv6Hextets(rawIp: string): number[] | null {
  const lower = rawIp.toLowerCase();
  if (lower.includes('%')) return null;
  let normalized = lower;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const v4Part = normalized.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const octets = v4Part.split('.').map((n) => Number.parseInt(n, 10));
    normalized = `${normalized.slice(0, lastColon + 1)}${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (halves.length === 2 && missing < 1) return null;
  const full = halves.length === 2 ? [...left, ...Array<string>(missing).fill('0'), ...right] : left;
  if (full.length !== 8) return null;
  const nums: number[] = [];
  for (const hex of full) {
    if (!/^[0-9a-f]{1,4}$/.test(hex)) return null;
    nums.push(Number.parseInt(hex, 16));
  }
  return nums;
}

function isBlockedIpv6(rawHost: string): boolean {
  const h = expandIpv6Hextets(rawHost);
  if (!h) return true;
  if (h.every((v) => v === 0)) return true;
  if (h.slice(0, 7).every((v) => v === 0) && h[7] === 1) return true;
  if (h.slice(0, 5).every((v) => v === 0) && (h[5] === 0xffff || h[5] === 0)) return true;
  if (h.slice(0, 4).every((v) => v === 0) && h[4] === 0xffff && h[5] === 0) return true;
  if (h[0] === 0x0064 && h[1] === 0xff9b && h.slice(2, 6).every((v) => v === 0)) return true;
  if ((h[0]! & 0xfe00) === 0xfc00) return true;
  if ((h[0]! & 0xffc0) === 0xfe80 || (h[0]! & 0xffc0) === 0xfec0) return true;
  if ((h[0]! & 0xff00) === 0xff00) return true;
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
  if (h[0] === 0x2001 && (h[1] === 0x0000 || h[1] === 0x0db8)) return true;
  if (h[0] === 0x2002) return true;
  return false;
}

export function assertPublicHttpsUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || SHELL_UNSAFE_RE.test(trimmed) || ENCODED_CTL_RE.test(trimmed)) {
    throw new Error(`非法资产 URL（仅支持公网 https:// 且禁止空白或控制字符）：${rawUrl}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`非法资产 URL 格式：${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`非法资产协议（仅支持 https://）：${rawUrl}`);
  }
  const authority = trimmed.slice('https://'.length).split(/[/?#]/, 1)[0] ?? '';
  if (parsed.username !== '' || parsed.password !== '' || authority.includes('@')) {
    throw new Error('资产 URL 禁止内嵌认证凭据');
  }
  if (!parsed.pathname || parsed.pathname === '/') {
    throw new Error('资产 URL 缺少有效资源路径');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || host.includes('%')) throw new Error('非法资产主机名');
  if (BLOCKED_EXACT_HOSTS.has(host) || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new Error(`禁止使用本地或内网资产地址（SSRF 防护）：${parsed.hostname}`);
  }
  const ipKind = net.isIP(host);
  if (ipKind === 4 && isBlockedIpv4(host)) {
    throw new Error(`禁止使用私网或回环 IPv4 资产地址（SSRF 防护）：${parsed.hostname}`);
  }
  if (ipKind === 6 && isBlockedIpv6(host)) {
    throw new Error(`禁止使用私网、回环或映射 IPv6 资产地址（SSRF 防护）：${parsed.hostname}`);
  }
  if (ipKind === 0 && !host.includes('.')) {
    throw new Error(`禁止使用无顶级域名的内网主机地址（SSRF 防护）：${parsed.hostname}`);
  }
  return trimmed;
}

function assertSafeRelativeSegment(label: string, val: string): void {
  if (!val) return;
  if (SHELL_UNSAFE_RE.test(val) || val.startsWith('/') || val.includes('\\') || val.split('/').includes('..')) {
    throw new Error(`资产字段 ${label} 包含非法路径或控制字符`);
  }
}

export function validateProfileAssets(assets: readonly ModelAssetSource[]): void {
  for (const asset of assets) {
    const repo = asset.repoOrUrl.trim();
    if (!repo || SHELL_UNSAFE_RE.test(repo)) {
      throw new Error(`资产 repoOrUrl 非法：${asset.repoOrUrl}`);
    }
    const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(repo);
    if (asset.sourceType === 'direct_url') {
      assertPublicHttpsUrl(repo);
    } else if (asset.sourceType === 'local_path') {
      if (hasScheme && !/^[A-Za-z]:[/\\]/.test(repo)) {
        throw new Error(`local_path 资产禁止使用协议头：${repo}`);
      }
      if (repo.split(/[/\\]/).includes('..')) {
        throw new Error(`local_path 资产禁止路径穿越：${repo}`);
      }
    } else if (hasScheme) {
      assertPublicHttpsUrl(repo);
    } else if (asset.sourceType === 'civitai') {
      if (!SAFE_CIVITAI_ID_RE.test(repo) && !SAFE_REPO_ID_RE.test(repo)) {
        throw new Error(`非法 Civitai 资产标识：${repo}`);
      }
    } else if (!SAFE_REPO_ID_RE.test(repo) || repo.includes('..')) {
      throw new Error(`非法仓库标识（需为 owner/repo 或公网 https://）：${repo}`);
    }

    if (asset.revision && (!SAFE_REVISION_RE.test(asset.revision) || asset.revision.includes('..') || asset.revision.startsWith('-'))) {
      throw new Error(`非法资产 revision：${asset.revision}`);
    }
    if (asset.filename) assertSafeRelativeSegment('filename', asset.filename);
    if (asset.targetSubdir) assertSafeRelativeSegment('targetSubdir', asset.targetSubdir);
  }
}
