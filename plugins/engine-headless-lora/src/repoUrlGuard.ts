import net from 'node:net';

const SHELL_UNSAFE_RE = /[\s\u0000-\u001f\u007f'"`\\;$|&<>()]/;
const ENCODED_CTL_RE = /%(?:00|0a|0d)/i;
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
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const a = parts[0]!;
  const b = parts[1]!;
  const c = parts[2]!;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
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
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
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
  const hextets = expandIpv6Hextets(rawHost);
  if (!hextets) return true;
  if (hextets.every((h) => h === 0)) return true; // :: unspecified
  if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) return true; // ::1 loopback
  const h0 = hextets[0]!;
  const h1 = hextets[1]!;
  const h5 = hextets[5]!;
  if (hextets.slice(0, 5).every((h) => h === 0) && (h5 === 0xffff || h5 === 0)) return true; // ::ffff:* & ::/96
  if (hextets.slice(0, 4).every((h) => h === 0) && hextets[4] === 0xffff && h5 === 0) return true; // ::ffff:0:0:0/96
  if (h0 === 0x0064 && h1 === 0xff9b && hextets.slice(2, 6).every((h) => h === 0)) return true; // NAT64
  if ((h0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA private
  if ((h0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h0 & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if ((h0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (h0 === 0x0100 && h1 === 0 && hextets[2] === 0 && hextets[3] === 0) return true; // 100::/64 discard
  if (h0 === 0x2001 && (h1 === 0x0000 || h1 === 0x0db8)) return true; // Teredo & documentation
  if (h0 === 0x2002) return true; // 6to4
  return false;
}

function assertPublicHttpsHost(rawHostname: string): void {
  const stripped = rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!stripped || stripped.includes('%')) {
    throw new Error('非法的训练内核仓库主机名');
  }
  if (BLOCKED_EXACT_HOSTS.has(stripped) || BLOCKED_HOST_SUFFIXES.some((s) => stripped.endsWith(s))) {
    throw new Error(`禁止使用本地或内网仓库地址（SSRF 防护）：${rawHostname}`);
  }
  const ipKind = net.isIP(stripped);
  if (ipKind === 4) {
    if (isBlockedIpv4(stripped)) {
      throw new Error(`禁止使用私网、回环或保留 IPv4 仓库地址：${rawHostname}`);
    }
    return;
  }
  if (ipKind === 6) {
    if (isBlockedIpv6(stripped)) {
      throw new Error(`禁止使用私网、回环、链路本地或映射 IPv6 仓库地址：${rawHostname}`);
    }
    return;
  }
  if (!stripped.includes('.')) {
    throw new Error(`禁止使用无顶级域名的内网主机地址：${rawHostname}`);
  }
}

export function validateRepoUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 2048 || SHELL_UNSAFE_RE.test(trimmed) || ENCODED_CTL_RE.test(trimmed)) {
    throw new Error(`非法的训练内核仓库地址（仅支持 https:// 且不可含空白或控制字符）：${url}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`非法的训练内核仓库 URL 格式：${url}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`非法的训练内核仓库协议（仅支持 https://）：${url}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('训练内核仓库地址禁止内嵌用户名或密码凭据');
  }
  const authority = trimmed.slice('https://'.length).split(/[/?#]/, 1)[0] ?? '';
  if (authority.includes('@')) {
    throw new Error('训练内核仓库地址禁止包含凭据分隔符 @');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('训练内核仓库地址不可携带查询参数或片段');
  }
  if (!parsed.pathname || parsed.pathname === '/') {
    throw new Error('训练内核仓库地址缺少有效的仓库路径');
  }
  assertPublicHttpsHost(parsed.hostname);
  return trimmed;
}
