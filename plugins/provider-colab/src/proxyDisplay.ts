import net from 'node:net';

export const BRIDGE_MAGIC = Buffer.from('NVBR', 'ascii');
export const FRAME_READY = 0;
export const FRAME_OPEN = 1;
export const FRAME_DATA = 2;
export const FRAME_CLOSE = 3;
const HEADER_LEN = 9;
const MAX_FRAME_LEN = 4 * 1024 * 1024;

export type ProxyMode = 'direct' | 'custom_proxy' | 'windows_bridge' | 'unreachable';

export interface ProxyResolution {
  effectiveProxyUrl: string;
  mode: ProxyMode;
  networkOk: boolean;
  detail: string;
  upstreamProxy?: string;
}

export interface ParsedProxyEndpoint {
  scheme: string;
  host: string;
  port: number;
  normalizedUrl: string;
  isLocalhost: boolean;
}

export interface DecodedBridgeFrame {
  type: number;
  connId: number;
  payload: Buffer;
}

const ALLOWED_PROXY_SCHEMES = new Set(['http', 'https', 'socks4', 'socks4a', 'socks5', 'socks5h']);
const HIDDEN_INVALID_PROXY_LABEL = '已隐藏无效代理地址';
const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const EXPLICIT_PORT_RE = /^[^/?#]+:(\d{1,5})(?:[/?#]|$)/;

function extractWindowsProxyCandidate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('=')) {
    const entries = new Map<string, string>();
    for (const part of trimmed.split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0) {
        entries.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
      }
    }
    return entries.get('https') || entries.get('http') || entries.get('socks') || null;
  }
  return trimmed;
}

/**
 * Formats a parsed proxy endpoint as `scheme://host:port` for display/diagnostics only,
 * stripping credentials, percent-encoded userinfo, paths, queries, and fragments.
 */
export function formatProxyEndpointForDisplay(
  endpoint: Pick<ParsedProxyEndpoint, 'scheme' | 'host' | 'port'>,
): string {
  const scheme = endpoint.scheme.trim().toLowerCase();
  if (!ALLOWED_PROXY_SCHEMES.has(scheme)) return HIDDEN_INVALID_PROXY_LABEL;
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
    return HIDDEN_INVALID_PROXY_LABEL;
  }
  const rawHost = endpoint.host.trim();
  const unbracketed =
    rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  if (!unbracketed || /[\s@/?#\\[\]%"'<>\u0000-\u001f\u007f]/.test(unbracketed)) {
    return HIDDEN_INVALID_PROXY_LABEL;
  }
  let hostDisplay: string;
  if (unbracketed.includes(':')) {
    if (!net.isIPv6(unbracketed)) return HIDDEN_INVALID_PROXY_LABEL;
    hostDisplay = `[${unbracketed}]`;
  } else {
    hostDisplay = unbracketed;
  }
  return `${scheme}://${hostDisplay}:${endpoint.port}`;
}

/**
 * Formats a raw proxy string as a safe display summary without echoing
 * invalid raw input or substrings of it.
 */
export function formatProxyUrlForDisplay(rawProxy: string): string {
  if (typeof rawProxy !== 'string') return HIDDEN_INVALID_PROXY_LABEL;
  const trimmed = rawProxy.trim();
  if (!trimmed) return HIDDEN_INVALID_PROXY_LABEL;
  const candidate = extractWindowsProxyCandidate(trimmed);
  if (candidate) {
    const hasExplicitScheme = EXPLICIT_SCHEME_RE.test(candidate);
    const hasExplicitPort = EXPLICIT_PORT_RE.test(candidate.replace(EXPLICIT_SCHEME_RE, ''));
    if (hasExplicitScheme || hasExplicitPort) {
      const parsed = parseProxyEndpoint(trimmed);
      if (parsed) {
        const isHttpLike = parsed.scheme === 'http' || parsed.scheme === 'https';
        if (!isHttpLike && !hasExplicitPort) return HIDDEN_INVALID_PROXY_LABEL;
        return formatProxyEndpointForDisplay(parsed);
      }
    }
  }
  if (EXPLICIT_SCHEME_RE.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const scheme = u.protocol.replace(/:$/, '').toLowerCase();
      if (!ALLOWED_PROXY_SCHEMES.has(scheme)) return HIDDEN_INVALID_PROXY_LABEL;
      const port = u.port
        ? Number(u.port)
        : scheme === 'https'
          ? 443
          : scheme === 'http'
            ? 80
            : Number.NaN;
      return formatProxyEndpointForDisplay({ scheme, host: u.hostname, port });
    } catch {
      return HIDDEN_INVALID_PROXY_LABEL;
    }
  }
  return HIDDEN_INVALID_PROXY_LABEL;
}

export function encodeBridgeFrame(type: number, connId: number, payload?: Buffer): Buffer {
  const len = payload ? payload.length : 0;
  const out = Buffer.allocUnsafe(HEADER_LEN + len);
  out.writeUInt8(type, 0);
  out.writeUInt32BE(connId >>> 0, 1);
  out.writeUInt32BE(len >>> 0, 5);
  if (payload && len > 0) payload.copy(out, HEADER_LEN);
  return out;
}

export class BridgeFrameDecoder {
  private buf: Buffer = Buffer.alloc(0);
  private magicSeen = false;

  push(chunk: Buffer): DecodedBridgeFrame[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const frames: DecodedBridgeFrame[] = [];

    if (!this.magicSeen) {
      const idx = this.buf.indexOf(BRIDGE_MAGIC);
      if (idx === -1) {
        if (this.buf.length > 4096) this.buf = this.buf.subarray(this.buf.length - 4);
        return frames;
      }
      this.buf = this.buf.subarray(idx + BRIDGE_MAGIC.length);
      this.magicSeen = true;
    }

    while (this.buf.length >= HEADER_LEN) {
      const type = this.buf.readUInt8(0);
      const connId = this.buf.readUInt32BE(1);
      const len = this.buf.readUInt32BE(5);
      if (len > MAX_FRAME_LEN) {
        throw new Error(`WSL proxy bridge frame too large: ${len}`);
      }
      if (this.buf.length < HEADER_LEN + len) break;
      const payload = len > 0 ? Buffer.from(this.buf.subarray(HEADER_LEN, HEADER_LEN + len)) : Buffer.alloc(0);
      this.buf = this.buf.subarray(HEADER_LEN + len);
      frames.push({ type, connId, payload });
    }
    return frames;
  }
}

export function parseWindowsProxyServer(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('=')) {
    const entries = new Map<string, string>();
    for (const part of trimmed.split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0) {
        entries.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
      }
    }
    const https = entries.get('https');
    if (https) return https.includes('://') ? https : `http://${https}`;
    const http = entries.get('http');
    if (http) return http.includes('://') ? http : `http://${http}`;
    const socks = entries.get('socks');
    if (socks) return socks.includes('://') ? socks : `socks5h://${socks}`;
    return null;
  }
  return trimmed.includes('://') ? trimmed : `http://${trimmed}`;
}

export function parseProxyEndpoint(proxyUrl: string): ParsedProxyEndpoint | null {
  const normalized = parseWindowsProxyServer(proxyUrl);
  if (!normalized) return null;
  try {
    const u = new URL(normalized);
    const scheme = u.protocol.replace(/:$/, '').toLowerCase();
    if (!['http', 'https', 'socks5', 'socks5h', 'socks4', 'socks4a'].includes(scheme)) return null;
    const host = u.hostname;
    const port = u.port ? Number(u.port) : scheme === 'https' ? 443 : 80;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    const isLocalhost = host === '127.0.0.1' || host.toLowerCase() === 'localhost' || host === '::1';
    return { scheme, host, port, normalizedUrl: normalized, isLocalhost };
  } catch {
    return null;
  }
}
