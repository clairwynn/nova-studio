import { execFile, spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { runWslScript, shellQuote, winPathToWsl } from './wslTransport.js';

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

export interface WslProxyBridgeDeps {
  probeGoogleFromWsl?: (distro: string, proxyUrl?: string) => Promise<boolean>;
  isWindowsTcpReachable?: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
  detectWindowsSystemProxy?: () => Promise<string | null>;
  ensureBridge?: (
    distro: string,
    pluginRootDir: string,
    upstream: ParsedProxyEndpoint,
  ) => Promise<string | null>;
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
  // Fallback for direct URLs containing `=` (e.g. query params or passwords with `=`)
  // without altering parseWindowsProxyServer / connection behavior.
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

export interface DecodedBridgeFrame {
  type: number;
  connId: number;
  payload: Buffer;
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
  // Windows ProxyServer may be "host:port" or "http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891"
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

export function isWindowsTcpReachable(host: string, port: number, timeoutMs = 450): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

export function detectWindowsSystemProxy(): Promise<string | null> {
  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    '';
  if (envProxy.trim()) {
    return Promise.resolve(parseWindowsProxyServer(envProxy));
  }
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { timeout: 3_000, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(stdout);
        if (!enabled) return resolve(null);
        const serverMatch = stdout.match(/ProxyServer\s+REG_SZ\s+(.+)/i);
        resolve(serverMatch?.[1] ? parseWindowsProxyServer(serverMatch[1]) : null);
      },
    );
  });
}

async function probeGoogleFromWsl(distro: string, proxyUrl?: string): Promise<boolean> {
  const proxyArgs = proxyUrl ? `-x ${shellQuote(proxyUrl)}` : '';
  const script = `if command -v curl >/dev/null 2>&1; then
  CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 4 ${proxyArgs} https://oauth2.googleapis.com/tokeninfo 2>/dev/null || true)
  CODE="\${CODE##*$'\n'}"
  case "$CODE" in
    2??|3??|4??) echo "NOVA_NET_OK:$CODE"; exit 0 ;;
  esac
  exit 1
else
  ${proxyUrl ? `export HTTPS_PROXY=${shellQuote(proxyUrl)} HTTP_PROXY=${shellQuote(proxyUrl)}` : ''}
  python3 -c 'import urllib.request, urllib.error
try:
    urllib.request.urlopen("https://oauth2.googleapis.com/tokeninfo", timeout=4)
    print("NOVA_NET_OK:200")
except urllib.error.HTTPError as e:
    print(f"NOVA_NET_OK:{e.code}")' 2>/dev/null
fi`;
  const r = await runWslScript(distro, script, { timeoutMs: 8_000 });
  return r.ok && r.stdout.includes('NOVA_NET_OK:');
}

export class WslProxyBridge {
  private child: ChildProcess | null = null;
  private bridgePort: number | null = null;
  private bridgeSignature = '';
  private bridgeScheme = 'http';
  private sockets = new Map<number, net.Socket>();
  private cache: { ts: number; sig: string; data: ProxyResolution } | null = null;
  private inflight: Promise<ProxyResolution> | null = null;
  private readonly probeGoogle: (distro: string, proxyUrl?: string) => Promise<boolean>;
  private readonly checkWindowsTcp: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
  private readonly detectSystemProxy: () => Promise<string | null>;
  private readonly startBridge: (
    distro: string,
    pluginRootDir: string,
    upstream: ParsedProxyEndpoint,
  ) => Promise<string | null>;

  constructor(deps?: WslProxyBridgeDeps) {
    this.probeGoogle = deps?.probeGoogleFromWsl ?? probeGoogleFromWsl;
    this.checkWindowsTcp = deps?.isWindowsTcpReachable ?? isWindowsTcpReachable;
    this.detectSystemProxy = deps?.detectWindowsSystemProxy ?? detectWindowsSystemProxy;
    this.startBridge =
      deps?.ensureBridge ?? ((distro, pluginRootDir, upstream) => this.ensureBridge(distro, pluginRootDir, upstream));
  }

  getCachedEffectiveProxyUrl(configuredProxyUrl?: string): string {
    if (this.child && !this.child.killed && this.child.exitCode === null && this.bridgePort) {
      return `${this.bridgeScheme}://127.0.0.1:${this.bridgePort}`;
    }
    if (this.cache?.data.effectiveProxyUrl) {
      return this.cache.data.effectiveProxyUrl;
    }
    return configuredProxyUrl?.trim() ?? '';
  }

  invalidate(): void {
    this.cache = null;
  }

  stop(): void {
    this.cache = null;
    this.bridgePort = null;
    this.bridgeSignature = '';
    for (const sock of this.sockets.values()) {
      sock.destroy();
    }
    this.sockets.clear();
    if (this.child) {
      try {
        this.child.stdin?.end();
        this.child.kill();
      } catch {
        // ignore
      }
      this.child = null;
    }
  }

  async resolveEffectiveProxy(opts: {
    distro: string;
    pluginRootDir: string;
    configuredProxyUrl?: string;
    forceProbe?: boolean;
  }): Promise<ProxyResolution> {
    const rawCfg = opts.configuredProxyUrl?.trim() ?? '';
    const sig = `${opts.distro}|${rawCfg}`;
    if (!opts.forceProbe && this.cache && this.cache.sig === sig && Date.now() - this.cache.ts < 60_000) {
      if (
        this.cache.data.mode !== 'windows_bridge' ||
        (this.child && !this.child.killed && this.child.exitCode === null && this.bridgePort)
      ) {
        return this.cache.data;
      }
    }
    if (!opts.forceProbe && this.inflight) return this.inflight;

    const task = this.resolveImpl(opts.distro, opts.pluginRootDir, rawCfg)
      .then((data) => {
        this.cache = { ts: Date.now(), sig, data };
        return data;
      })
      .finally(() => {
        if (this.inflight === task) this.inflight = null;
      });
    this.inflight = task;
    return task;
  }

  private async resolveImpl(distro: string, pluginRootDir: string, rawCfg: string): Promise<ProxyResolution> {
    if (rawCfg) {
      const parsed = parseProxyEndpoint(rawCfg);
      if (!parsed) {
        this.stop();
        return {
          effectiveProxyUrl: '',
          mode: 'unreachable',
          networkOk: false,
          detail: '代理地址格式无效（已隐藏原始输入，仅支持 http/https/socks4/socks4a/socks5/socks5h）',
        };
      }
      const customDisplay = formatProxyUrlForDisplay(rawCfg);
      // First test whether WSL2 can use the configured proxy directly (e.g. mirrored mode or LAN IP)
      if (await this.probeGoogle(distro, parsed.normalizedUrl)) {
        this.stop();
        return {
          effectiveProxyUrl: parsed.normalizedUrl,
          mode: 'custom_proxy',
          networkOk: true,
          detail: `WSL2 已通过自定义代理连通 Google（${customDisplay}）`,
          upstreamProxy: customDisplay,
        };
      }
      // If configured proxy points to Windows localhost (127.0.0.1:7890), automatically bridge it into WSL2 NAT
      if (parsed.isLocalhost && (await this.checkWindowsTcp(parsed.host, parsed.port))) {
        const bridged = await this.startBridge(distro, pluginRootDir, parsed);
        if (bridged && (await this.probeGoogle(distro, bridged))) {
          return {
            effectiveProxyUrl: bridged,
            mode: 'windows_bridge',
            networkOk: true,
            detail: `已自动桥接 Windows 本机代理（${customDisplay} → WSL2 ${formatProxyUrlForDisplay(bridged)}）`,
            upstreamProxy: customDisplay,
          };
        }
      }
      this.stop();
      return {
        effectiveProxyUrl: parsed.normalizedUrl,
        mode: 'unreachable',
        networkOk: false,
        detail: `无法通过代理 ${customDisplay} 访问 Google，请检查代理软件是否运行`,
      };
    }

    // No explicit proxy configured: test direct Google access from WSL2 first
    if (await this.probeGoogle(distro)) {
      this.stop();
      return {
        effectiveProxyUrl: '',
        mode: 'direct',
        networkOk: true,
        detail: 'WSL2 可直连 Google Colab 服务',
      };
    }

    // Fallback: detect Windows system/env proxy and bridge it automatically into WSL2
    const winProxy = await this.detectSystemProxy();
    const winDisplay = winProxy ? formatProxyUrlForDisplay(winProxy) : '';
    const parsed = winProxy ? parseProxyEndpoint(winProxy) : null;
    if (parsed && (await this.checkWindowsTcp(parsed.host, parsed.port))) {
      // Check if WSL2 mirrored networking can already reach it directly
      if (await this.probeGoogle(distro, parsed.normalizedUrl)) {
        this.stop();
        return {
          effectiveProxyUrl: parsed.normalizedUrl,
          mode: 'custom_proxy',
          networkOk: true,
          detail: `已自动复用本机系统代理（${winDisplay}）`,
          upstreamProxy: winDisplay,
        };
      }
      const bridged = await this.startBridge(distro, pluginRootDir, parsed);
      if (bridged && (await this.probeGoogle(distro, bridged))) {
        return {
          effectiveProxyUrl: bridged,
          mode: 'windows_bridge',
          networkOk: true,
          detail: `已自动桥接 Windows 系统代理（${winDisplay} → WSL2 ${formatProxyUrlForDisplay(bridged)}）`,
          upstreamProxy: winDisplay,
        };
      }
    }

    this.stop();
    return {
      effectiveProxyUrl: '',
      mode: 'unreachable',
      networkOk: false,
      detail: winProxy
        ? `检测到 Windows 代理（${winDisplay}），但仍无法连通 Google，请检查代理节点或网络`
        : 'WSL2 无法直连 Google 且未检测到可用的 Windows 系统代理，请开启代理软件或在插件设置中配置代理',
    };
  }

  private async ensureBridge(
    distro: string,
    pluginRootDir: string,
    upstream: ParsedProxyEndpoint,
  ): Promise<string | null> {
    const sig = `${distro}|${upstream.scheme}://${upstream.host}:${upstream.port}`;
    if (
      this.child &&
      !this.child.killed &&
      this.child.exitCode === null &&
      this.bridgeSignature === sig &&
      this.bridgePort
    ) {
      return `${this.bridgeScheme}://127.0.0.1:${this.bridgePort}`;
    }

    this.stop();
    const scriptWsl = winPathToWsl(path.join(pluginRootDir, 'scripts', 'nova_wsl_proxy_bridge.py'));
    const child = spawn('wsl.exe', ['-d', distro, '--', '/usr/bin/env', 'python3', '-u', scriptWsl], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, WSL_UTF8: '1' },
    });
    this.child = child;
    this.bridgeSignature = sig;
    this.bridgeScheme = upstream.scheme;
    child.stdin?.on('error', () => {});

    const decoder = new BridgeFrameDecoder();
    const sendToWsl = (frame: Buffer) => {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(frame);
      }
    };

    const closeSocket = (connId: number, notifyWsl: boolean) => {
      const s = this.sockets.get(connId);
      if (s) {
        this.sockets.delete(connId);
        s.destroy();
      }
      if (notifyWsl) sendToWsl(encodeBridgeFrame(FRAME_CLOSE, connId));
    };

    const readyPort = await new Promise<number | null>((resolve) => {
      let settled = false;
      const done = (port: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(port);
      };
      const timer = setTimeout(() => done(null), 8_000);

      child.stdout?.on('data', (chunk: Buffer) => {
        let frames: DecodedBridgeFrame[];
        try {
          frames = decoder.push(chunk);
        } catch {
          this.stop();
          done(null);
          return;
        }
        for (const f of frames) {
          if (f.type === FRAME_READY) {
            this.bridgePort = f.connId;
            done(f.connId);
          } else if (f.type === FRAME_OPEN) {
            const sock = net.createConnection({ host: upstream.host, port: upstream.port });
            sock.setNoDelay(true);
            this.sockets.set(f.connId, sock);
            sock.on('data', (data: Buffer) => {
              sendToWsl(encodeBridgeFrame(FRAME_DATA, f.connId, data));
            });
            sock.once('close', () => closeSocket(f.connId, true));
            sock.once('error', () => closeSocket(f.connId, true));
          } else if (f.type === FRAME_DATA) {
            const sock = this.sockets.get(f.connId);
            if (sock && !sock.destroyed) sock.write(f.payload);
          } else if (f.type === FRAME_CLOSE) {
            closeSocket(f.connId, false);
          }
        }
      });

      child.once('error', () => {
        if (this.child === child) this.stop();
        done(null);
      });
      child.once('exit', () => {
        if (this.child === child) this.stop();
        done(null);
      });
    });

    if (!readyPort) {
      this.stop();
      return null;
    }
    return `${this.bridgeScheme}://127.0.0.1:${readyPort}`;
  }
}
