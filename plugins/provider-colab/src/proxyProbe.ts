import { execFile } from 'node:child_process';
import net from 'node:net';
import {
  formatProxyUrlForDisplay,
  parseProxyEndpoint,
  parseWindowsProxyServer,
  type ParsedProxyEndpoint,
  type ProxyResolution,
} from './proxyDisplay.js';
import { runWslScript, shellQuote } from './wslTransport.js';

export interface WslProxyBridgeDeps {
  probeGoogleFromWsl?: (distro: string, proxyUrl?: string) => Promise<boolean>;
  isWindowsTcpReachable?: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
  detectWindowsSystemProxy?: () => Promise<string | null>;
  ensureBridge?: (distro: string, pluginRootDir: string, upstream: ParsedProxyEndpoint) => Promise<string | null>;
  isBridgeAlive?: () => boolean;
  reconnectBackoffMs?: readonly number[];
  maxHealWindowMs?: number;
  upstreamFailureThreshold?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onStateChanged?: (resolution: ProxyResolution) => void;
}

export function isWindowsTcpReachable(host: string, port: number, timeoutMs = 450): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    const done = (ok: boolean) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

export function detectWindowsSystemProxy(): Promise<string | null> {
  const envProxy =
    process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY ||
    process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy || '';
  if (envProxy.trim()) return Promise.resolve(parseWindowsProxyServer(envProxy));
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { timeout: 3_000, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(stdout)) return resolve(null);
        const serverMatch = stdout.match(/ProxyServer\s+REG_SZ\s+(.+)/i);
        resolve(serverMatch?.[1] ? parseWindowsProxyServer(serverMatch[1]) : null);
      },
    );
  });
}

export async function probeGoogleFromWsl(distro: string, proxyUrl?: string): Promise<boolean> {
  const requireConnect = Boolean(proxyUrl && /^https?:/i.test(proxyUrl));
  const proxyArgs = proxyUrl ? `-x ${shellQuote(proxyUrl)} --noproxy ''` : "--noproxy '*'";
  const script = `if command -v curl >/dev/null 2>&1; then
  STATUS=$(curl -s -o /dev/null -w '%{http_connect}:%{http_code}' --max-time 4 ${proxyArgs} https://colab.research.google.com/tun/m/assignments 2>/dev/null || true)
  CODE="\${STATUS#*:}"
  CONNECT="\${STATUS%%:*}"
  if [ ${requireConnect ? 1 : 0} -eq 1 ] && [ "$CONNECT" != "200" ]; then exit 1; fi
  case "$CODE" in
    2??|3??|4??) echo "STELAXIS_NET_OK:$CODE"; exit 0 ;;
  esac
  exit 1
else
  ${proxyUrl
    ? `export HTTPS_PROXY=${shellQuote(proxyUrl)} HTTP_PROXY=${shellQuote(proxyUrl)} ALL_PROXY=${shellQuote(proxyUrl)} NO_PROXY='' no_proxy=''`
    : 'unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy'}
  python3 -c 'import urllib.request, urllib.error
try:
    resp = urllib.request.urlopen("https://colab.research.google.com/tun/m/assignments", timeout=4)
    if 200 <= resp.status < 500:
        print(f"STELAXIS_NET_OK:{resp.status}")
except urllib.error.HTTPError as e:
    if 200 <= e.code < 500:
        print(f"STELAXIS_NET_OK:{e.code}")' 2>/dev/null
fi`;
  const r = await runWslScript(distro, script, { timeoutMs: 8_000 });
  return r.ok && r.stdout.includes('STELAXIS_NET_OK:');
}

export function defaultSleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('aborted')); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new Error('aborted')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface ProxyResolveStrategyOpts {
  distro: string;
  pluginRootDir: string;
  rawCfg: string;
  isStale: () => boolean;
  probeGoogle: (distro: string, proxyUrl?: string) => Promise<boolean>;
  checkWindowsTcp: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
  detectSystemProxy: () => Promise<string | null>;
  ensureBridge: (upstream: ParsedProxyEndpoint) => Promise<string | null>;
  teardownChild: () => void;
  markCustomBridgeAlive: () => void;
}

export async function runProxyResolveStrategy(opts: ProxyResolveStrategyOpts): Promise<ProxyResolution> {
  const { distro, rawCfg, isStale } = opts;
  if (rawCfg) {
    const parsed = parseProxyEndpoint(rawCfg);
    if (!parsed) {
      if (!isStale()) opts.teardownChild();
      return {
        effectiveProxyUrl: '', mode: 'unreachable', networkOk: false,
        detail: '代理地址格式无效（已隐藏原始输入，仅支持 http/https/socks4/socks4a/socks5/socks5h）',
      };
    }
    const customDisplay = formatProxyUrlForDisplay(rawCfg);
    if (await opts.probeGoogle(distro, parsed.normalizedUrl)) {
      if (!isStale()) opts.teardownChild();
      return {
        effectiveProxyUrl: parsed.normalizedUrl, mode: 'custom_proxy', networkOk: true,
        detail: `WSL2 已通过自定义代理连通 Google（${customDisplay}）`, upstreamProxy: customDisplay,
      };
    }
    if (!isStale() && parsed.isLocalhost && (await opts.checkWindowsTcp(parsed.host, parsed.port))) {
      const bridged = await opts.ensureBridge(parsed);
      if (!isStale() && bridged && (await opts.probeGoogle(distro, bridged))) {
        if (!isStale()) opts.markCustomBridgeAlive();
        return {
          effectiveProxyUrl: bridged, mode: 'windows_bridge', networkOk: true,
          detail: `已自动桥接 Windows 本机代理（${customDisplay} → WSL2 ${formatProxyUrlForDisplay(bridged)}）`,
          upstreamProxy: customDisplay,
        };
      }
    }
    if (!isStale()) opts.teardownChild();
    return {
      effectiveProxyUrl: parsed.normalizedUrl, mode: 'unreachable', networkOk: false,
      detail: `无法通过代理 ${customDisplay} 访问 Google，请检查代理软件是否运行`,
    };
  }

  if (await opts.probeGoogle(distro)) {
    if (!isStale()) opts.teardownChild();
    return { effectiveProxyUrl: '', mode: 'direct', networkOk: true, detail: 'WSL2 可直连 Google Colab 服务' };
  }

  const winProxy = !isStale() ? await opts.detectSystemProxy() : null;
  const winDisplay = winProxy ? formatProxyUrlForDisplay(winProxy) : '';
  const parsed = winProxy ? parseProxyEndpoint(winProxy) : null;
  if (!isStale() && parsed && (await opts.checkWindowsTcp(parsed.host, parsed.port))) {
    if (await opts.probeGoogle(distro, parsed.normalizedUrl)) {
      if (!isStale()) opts.teardownChild();
      return {
        effectiveProxyUrl: parsed.normalizedUrl, mode: 'custom_proxy', networkOk: true,
        detail: `已自动复用本机系统代理（${winDisplay}）`, upstreamProxy: winDisplay,
      };
    }
    const bridged = await opts.ensureBridge(parsed);
    if (!isStale() && bridged && (await opts.probeGoogle(distro, bridged))) {
      if (!isStale()) opts.markCustomBridgeAlive();
      return {
        effectiveProxyUrl: bridged, mode: 'windows_bridge', networkOk: true,
        detail: `已自动桥接 Windows 系统代理（${winDisplay} → WSL2 ${formatProxyUrlForDisplay(bridged)}）`,
        upstreamProxy: winDisplay,
      };
    }
  }

  if (!isStale()) opts.teardownChild();
  return {
    effectiveProxyUrl: '', mode: 'unreachable', networkOk: false,
    detail: winProxy
      ? `检测到 Windows 代理（${winDisplay}），但仍无法连通 Google，请检查代理节点或网络`
      : 'WSL2 无法直连 Google 且未检测到可用的 Windows 系统代理，请开启代理软件或在插件设置中配置代理',
  };
}

export async function runBoundedSelfHealLoop(opts: {
  backoffMs: readonly number[];
  maxWindowMs: number;
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal: AbortSignal;
  isStale: () => boolean;
  inflight?: Promise<ProxyResolution>;
  probeOnce: () => Promise<ProxyResolution>;
}): Promise<ProxyResolution | null> {
  const startedAt = opts.now();
  const delays = opts.backoffMs.length > 0 ? opts.backoffMs : [0];
  let lastRes: ProxyResolution | null = null;

  if (opts.inflight) {
    const cur = await opts.inflight.catch(() => null);
    if (opts.signal.aborted || opts.isStale()) return null;
    if (cur?.networkOk) return cur;
  }

  for (const delay of delays) {
    if (opts.signal.aborted || opts.isStale()) return null;
    const elapsed = opts.now() - startedAt;
    if (elapsed >= opts.maxWindowMs && lastRes !== null) break;
    const waitMs = Math.min(Math.max(0, delay), Math.max(0, opts.maxWindowMs - elapsed));
    if (waitMs > 0) {
      try {
        await opts.sleep(waitMs, opts.signal);
      } catch {
        return null;
      }
    }
    if (opts.signal.aborted || opts.isStale()) return null;
    const res = await opts.probeOnce();
    if (opts.signal.aborted || opts.isStale()) return null;
    lastRes = res;
    if (res.networkOk) return res;
  }
  return lastRes;
}
