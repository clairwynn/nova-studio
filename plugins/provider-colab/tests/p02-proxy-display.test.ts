import { describe, expect, it } from 'vitest';
import {
  formatProxyEndpointForDisplay,
  formatProxyUrlForDisplay,
  WslProxyBridge,
  type ParsedProxyEndpoint,
  type WslProxyBridgeDeps,
} from '../src/wslProxyBridge.js';

const HIDDEN_LABEL = '已隐藏无效代理地址';
const ALL_SCHEMES = ['http', 'https', 'socks4', 'socks4a', 'socks5', 'socks5h'] as const;

function assertZeroLeaks(text: string, forbidden: readonly string[]): void {
  for (const token of forbidden) {
    expect(text, `expected "${text}" not to leak "${token}"`).not.toContain(token);
  }
}

interface FakeCallLog {
  probes: Array<{ distro: string; proxyUrl: string | undefined }>;
  tcp: Array<{ host: string; port: number }>;
  bridges: Array<{ distro: string; pluginRootDir: string; upstream: ParsedProxyEndpoint }>;
  detectCount: number;
}

function createFakeDeps(overrides: Partial<WslProxyBridgeDeps>): { deps: WslProxyBridgeDeps; log: FakeCallLog } {
  const log: FakeCallLog = { probes: [], tcp: [], bridges: [], detectCount: 0 };
  const deps: WslProxyBridgeDeps = {
    probeGoogleFromWsl: async (distro, proxyUrl) => {
      log.probes.push({ distro, proxyUrl });
      return overrides.probeGoogleFromWsl ? overrides.probeGoogleFromWsl(distro, proxyUrl) : false;
    },
    isWindowsTcpReachable: async (host, port, timeoutMs) => {
      log.tcp.push({ host, port });
      return overrides.isWindowsTcpReachable ? overrides.isWindowsTcpReachable(host, port, timeoutMs) : false;
    },
    detectWindowsSystemProxy: async () => {
      log.detectCount += 1;
      return overrides.detectWindowsSystemProxy ? overrides.detectWindowsSystemProxy() : null;
    },
    ensureBridge: async (distro, pluginRootDir, upstream) => {
      log.bridges.push({ distro, pluginRootDir, upstream });
      return overrides.ensureBridge ? overrides.ensureBridge(distro, pluginRootDir, upstream) : null;
    },
  };
  return { deps, log };
}

describe('formatProxyEndpointForDisplay & formatProxyUrlForDisplay', () => {
  it('formats all 6 schemes with credentials, encoding, multi-@, query, path, fragment, and IPv6 safely', () => {
    const leaked = ['demoUser', 'demoPass', 'u%3Ap%40%20x', 'acct@corp', 'p@ss', 'TOK_SECRET', 'token=', 'sig=', '/proxy', '#anchor', '@', '?', '&'];
    for (const scheme of ALL_SCHEMES) {
      expect(formatProxyEndpointForDisplay({ scheme, host: '127.0.0.1', port: 7890 })).toBe(`${scheme}://127.0.0.1:7890`);
      expect(formatProxyEndpointForDisplay({ scheme: scheme.toUpperCase(), host: '::1', port: 7890 })).toBe(`${scheme}://[::1]:7890`);
      expect(formatProxyEndpointForDisplay({ scheme, host: '[::1]', port: 7890 })).toBe(`${scheme}://[::1]:7890`);
      const variants = [
        `${scheme}://demoUser:demoPass@127.0.0.1:7890`,
        `${scheme}://demoUser@127.0.0.1:7890`,
        `${scheme}://u%3Ap%40%20x:demoPass@127.0.0.1:7890`,
        `${scheme}://acct@corp:p@ss@127.0.0.1:7890`,
        `${scheme}://demoUser:demoPass@127.0.0.1:7890/proxy?token=TOK_SECRET&sig=1#anchor`,
      ];
      for (const raw of variants) {
        const display = formatProxyUrlForDisplay(raw);
        expect(display).toBe(`${scheme}://127.0.0.1:7890`);
        assertZeroLeaks(display, leaked);
      }
      const ipv6Display = formatProxyUrlForDisplay(`${scheme}://u%3Ap%40%20x:demoPass@[::1]:7890/proxy?token=TOK_SECRET#anchor`);
      expect(ipv6Display).toBe(`${scheme}://[::1]:7890`);
      assertZeroLeaks(ipv6Display, leaked);
    }
    expect(formatProxyUrlForDisplay('https://demoUser:p=@127.0.0.1:8443?token=TOK_SECRET&b=2#anchor')).toBe('https://127.0.0.1:8443');
    expect(formatProxyUrlForDisplay('http://demoUser:demoPass@127.0.0.1/proxy?token=TOK_SECRET')).toBe('http://127.0.0.1:80');
    expect(formatProxyUrlForDisplay('https://demoUser:demoPass@127.0.0.1/proxy?token=TOK_SECRET')).toBe('https://127.0.0.1:443');
    expect(formatProxyUrlForDisplay('http=demoUser:demoPass@127.0.0.1:7890;https=https://u%3Ap%40%20x:demoPass@127.0.0.1:7891/proxy?token=TOK_SECRET#anchor')).toBe('https://127.0.0.1:7891');
    expect(formatProxyUrlForDisplay('socks=demoUser:demoPass@127.0.0.1:1080')).toBe('socks5h://127.0.0.1:1080');
  });

  it('rejects invalid endpoints and never echoes raw malformed, missing-port, or unsupported inputs', () => {
    const badEndpoints: Array<Pick<ParsedProxyEndpoint, 'scheme' | 'host' | 'port'>> = [
      { scheme: 'ftp', host: '127.0.0.1', port: 21 },
      { scheme: 'http', host: '127.0.0.1', port: 0 },
      { scheme: 'http', host: '127.0.0.1', port: 65536 },
      { scheme: 'http', host: '127.0.0.1', port: 7890.5 },
      { scheme: 'http', host: 'u:SECRET@127.0.0.1', port: 7890 },
      { scheme: 'http', host: '127.0.0.1/SECRET', port: 7890 },
      { scheme: 'socks5', host: 'not:ipv6:SECRET', port: 7890 },
    ];
    for (const ep of badEndpoints) expect(formatProxyEndpointForDisplay(ep)).toBe(HIDDEN_LABEL);

    const invalidInputs = [
      'socks5://u:SECRET@bad:99999',
      'ftp://u:SECRET@h:21',
      'ws://u:SECRET@h:8080',
      'not a url SECRET',
      'socks5://u:SECRET@localhost',
      'socks5h://u:SECRET@localhost?token=QTOK',
      'http=ONLY_SECRET_VALUE',
      'secret_prefix/path:8080',
      'secret_prefix/http://evil.invalid:8080',
      'http://user:SECRET@[not-ipv6]:7890',
      'socks5://u:SECRET@127.0.0.1:0',
      '',
      '   ',
    ];
    const forbidden = ['SECRET', 'QTOK', 'ONLY_SECRET_VALUE', 'secret_prefix', 'evil.invalid', 'bad', '99999', 'localhost', 'not-ipv6', 'u:'];
    for (const raw of invalidInputs) {
      const display = formatProxyUrlForDisplay(raw);
      expect(display, `raw input "${raw}" must return hidden label`).toBe(HIDDEN_LABEL);
      assertZeroLeaks(display, forbidden);
    }
  });
});

describe('WslProxyBridge.resolveEffectiveProxy display safety (offline fakes)', () => {
  const baseOpts = { distro: 'Ubuntu-Test', pluginRootDir: 'C:\\fake-plugin', forceProbe: true };

  it('handles custom proxy direct passthrough while preserving real effectiveProxyUrl', async () => {
    const rawCfg = 'socks5h://demoUser:u%3Ap%40%20x@127.0.0.1:7890/p#frag';
    const secrets = ['demoUser', 'u%3Ap%40%20x', '/p', '#frag', '@'];
    const { deps, log } = createFakeDeps({ probeGoogleFromWsl: async () => true });
    const bridge = new WslProxyBridge(deps);

    const res = await bridge.resolveEffectiveProxy({ ...baseOpts, configuredProxyUrl: rawCfg });
    expect(res).toMatchObject({
      mode: 'custom_proxy',
      networkOk: true,
      effectiveProxyUrl: rawCfg,
      detail: 'WSL2 已通过自定义代理连通 Google（socks5h://127.0.0.1:7890）',
      upstreamProxy: 'socks5h://127.0.0.1:7890',
    });
    expect(bridge.getCachedEffectiveProxyUrl()).toBe(rawCfg);
    assertZeroLeaks(res.detail, secrets);
    assertZeroLeaks(res.upstreamProxy ?? '', secrets);
    expect(log.probes).toEqual([{ distro: 'Ubuntu-Test', proxyUrl: rawCfg }]);
    expect(log.bridges).toHaveLength(0);
    expect(log.detectCount).toBe(0);
  });

  it('handles custom proxy Windows bridge and sanitizes both upstream and bridge display URLs', async () => {
    const rawCfg = 'socks5://acct@corp:p%40ss@127.0.0.1:7891/up#u';
    const fakeBridged = 'socks5://brUser:brPass@127.0.0.1:41234?token=BR_TOK#br';
    const secrets = ['acct@corp', 'p%40ss', 'brUser', 'brPass', 'BR_TOK', 'token=', '/up', '#u', '#br', '@', '?'];
    const { deps, log } = createFakeDeps({
      probeGoogleFromWsl: async (_distro, proxyUrl) => proxyUrl === fakeBridged,
      isWindowsTcpReachable: async () => true,
      ensureBridge: async () => fakeBridged,
    });
    const res = await new WslProxyBridge(deps).resolveEffectiveProxy({ ...baseOpts, configuredProxyUrl: rawCfg });
    expect(res).toMatchObject({
      mode: 'windows_bridge',
      networkOk: true,
      effectiveProxyUrl: fakeBridged,
      detail: '已自动桥接 Windows 本机代理（socks5://127.0.0.1:7891 → WSL2 socks5://127.0.0.1:41234）',
      upstreamProxy: 'socks5://127.0.0.1:7891',
    });
    assertZeroLeaks(res.detail, secrets);
    assertZeroLeaks(res.upstreamProxy ?? '', secrets);
    expect(log.probes).toEqual([
      { distro: 'Ubuntu-Test', proxyUrl: rawCfg },
      { distro: 'Ubuntu-Test', proxyUrl: fakeBridged },
    ]);
    expect(log.tcp).toEqual([{ host: '127.0.0.1', port: 7891 }]);
    expect(log.bridges[0]?.upstream.normalizedUrl).toBe(rawCfg);
  });

  it('handles unreachable custom proxy without leaking credentials while retaining normalized URL', async () => {
    const rawCfg = 'https://acct@org:enc%3Asecret@127.0.0.1:8443/sub#anc';
    const { deps, log } = createFakeDeps({});
    const res = await new WslProxyBridge(deps).resolveEffectiveProxy({ ...baseOpts, configuredProxyUrl: rawCfg });
    expect(res).toMatchObject({
      mode: 'unreachable',
      networkOk: false,
      effectiveProxyUrl: rawCfg,
      detail: '无法通过代理 https://127.0.0.1:8443 访问 Google，请检查代理软件是否运行',
    });
    expect(res.upstreamProxy).toBeUndefined();
    assertZeroLeaks(res.detail, ['acct@org', 'enc%3Asecret', '/sub', '#anc', '@']);
    expect(log.bridges).toHaveLength(0);
  });

  it('handles invalid configured proxy inputs with empty effectiveProxyUrl and zero I/O calls', async () => {
    const badConfigs = [
      { raw: 'socks5h://qUser:PASS_Q@localhost:7890?token=TOK_Q', leaks: ['qUser', 'PASS_Q', 'TOK_Q', 'localhost'] },
      { raw: 'socks5://pUser:PASS_P@bad.invalid:99999', leaks: ['pUser', 'PASS_P', 'bad.invalid', '99999'] },
      { raw: 'ftp://fUser:PASS_F@h.invalid:21', leaks: ['fUser', 'PASS_F', 'h.invalid'] },
      { raw: 'not a url PASS_RAW', leaks: ['not a url', 'PASS_RAW'] },
    ];
    for (const item of badConfigs) {
      const { deps, log } = createFakeDeps({});
      const res = await new WslProxyBridge(deps).resolveEffectiveProxy({ ...baseOpts, configuredProxyUrl: item.raw });
      expect(res).toMatchObject({
        mode: 'unreachable',
        networkOk: false,
        effectiveProxyUrl: '',
        detail: '代理地址格式无效（已隐藏原始输入，仅支持 http/https/socks4/socks4a/socks5/socks5h）',
      });
      expect(res.upstreamProxy).toBeUndefined();
      assertZeroLeaks(res.detail, item.leaks);
      expect(log.probes).toHaveLength(0);
      expect(log.tcp).toHaveLength(0);
      expect(log.bridges).toHaveLength(0);
      expect(log.detectCount).toBe(0);
    }
  });

  it('handles system proxy direct reuse, bridge, valid-unreachable, malformed-unreachable, direct, and none', async () => {
    const sysDirect = 'http://sysUser:sys%40Pass@127.0.0.1:7892/sys#s';
    const d1 = createFakeDeps({
      detectWindowsSystemProxy: async () => sysDirect,
      isWindowsTcpReachable: async () => true,
      probeGoogleFromWsl: async (_d, p) => p === sysDirect,
    });
    const r1 = await new WslProxyBridge(d1.deps).resolveEffectiveProxy(baseOpts);
    expect(r1).toMatchObject({
      mode: 'custom_proxy',
      networkOk: true,
      effectiveProxyUrl: sysDirect,
      upstreamProxy: 'http://127.0.0.1:7892',
      detail: '已自动复用本机系统代理（http://127.0.0.1:7892）',
    });
    assertZeroLeaks(r1.detail, ['sysUser', 'sys%40Pass', '/sys', '#s', '@']);

    const sysMulti = 'http=unused:NO@127.0.0.1:1;https=https://sysU:sysP@127.0.0.1:7893/p#f';
    const sysBridged = 'https://bU:bP@127.0.0.1:41235?token=SYS_BR_TOK';
    const d2 = createFakeDeps({
      detectWindowsSystemProxy: async () => sysMulti,
      isWindowsTcpReachable: async () => true,
      probeGoogleFromWsl: async (_d, p) => p === sysBridged,
      ensureBridge: async () => sysBridged,
    });
    const r2 = await new WslProxyBridge(d2.deps).resolveEffectiveProxy(baseOpts);
    expect(r2).toMatchObject({
      mode: 'windows_bridge',
      networkOk: true,
      effectiveProxyUrl: sysBridged,
      upstreamProxy: 'https://127.0.0.1:7893',
      detail: '已自动桥接 Windows 系统代理（https://127.0.0.1:7893 → WSL2 https://127.0.0.1:41235）',
    });
    assertZeroLeaks(r2.detail, ['unused', 'NO', 'sysU', 'sysP', 'bU', 'bP', 'SYS_BR_TOK', 'token=', '/p', '#f', '@', '?']);

    const d3 = createFakeDeps({ detectWindowsSystemProxy: async () => 'socks4a://s4User:s4%3APass@127.0.0.1:1080/p#f' });
    const r3 = await new WslProxyBridge(d3.deps).resolveEffectiveProxy(baseOpts);
    expect(r3).toMatchObject({
      mode: 'unreachable',
      networkOk: false,
      effectiveProxyUrl: '',
      detail: '检测到 Windows 代理（socks4a://127.0.0.1:1080），但仍无法连通 Google，请检查代理节点或网络',
    });
    assertZeroLeaks(r3.detail, ['s4User', 's4%3APass', '/p', '#f', '@']);

    const d4 = createFakeDeps({ detectWindowsSystemProxy: async () => 'socks5://malUser:MAL_SECRET@bad.invalid:99999?token=MAL_TOK' });
    const r4 = await new WslProxyBridge(d4.deps).resolveEffectiveProxy(baseOpts);
    expect(r4).toMatchObject({
      mode: 'unreachable',
      networkOk: false,
      effectiveProxyUrl: '',
      detail: `检测到 Windows 代理（${HIDDEN_LABEL}），但仍无法连通 Google，请检查代理节点或网络`,
    });
    assertZeroLeaks(r4.detail, ['malUser', 'MAL_SECRET', 'bad.invalid', '99999', 'MAL_TOK', 'token=']);

    const d5 = createFakeDeps({ probeGoogleFromWsl: async () => true });
    expect(await new WslProxyBridge(d5.deps).resolveEffectiveProxy(baseOpts)).toMatchObject({
      mode: 'direct',
      networkOk: true,
      effectiveProxyUrl: '',
      detail: 'WSL2 可直连 Google Colab 服务',
    });
    expect(d5.log.detectCount).toBe(0);

    const d6 = createFakeDeps({});
    expect(await new WslProxyBridge(d6.deps).resolveEffectiveProxy(baseOpts)).toMatchObject({
      mode: 'unreachable',
      networkOk: false,
      effectiveProxyUrl: '',
      detail: 'WSL2 无法直连 Google 且未检测到可用的 Windows 系统代理，请开启代理软件或在插件设置中配置代理',
    });
  });
});
