import { describe, expect, it } from 'vitest';
import type { PluginDiagnosticItem } from '@stelaxis/plugin-sdk';
import { CoreCapabilityRegistry } from '../src/index.js';

const MAX_DETAIL_LEN = 240;
const VALID_SEVERITIES = new Set<string>(['ok', 'info', 'warning', 'error']);
const ALL_SCHEMES = ['http', 'https', 'socks4', 'socks4a', 'socks5', 'socks5h', 'ws', 'wss', 'ftp'] as const;
const HOST_PORT = 'proxy.example.invalid:7890';
const BASIC_CRED = 'demoUser01:demoPass01';
const ONLY_USER = 'demoSecretUser02';
const ENC_CRED = 'demoEncUser%3AdemoEncPass%401';
const MULTI_AT_CRED = 'demoAcct03@demoCorp03:demoP@ssWord03';
const TRUNC_END = 'demoTruncUserEnd:demoLongSecretWithoutAtEnd';
const TRUNC_MID = 'demoTruncUserMid:demoLongSecretWithoutAtMid';
const TRUNC_PAREN = 'demoTruncUserParen:demoLongSecretWithoutAtParen';
const Q_FULL = '?token=demoTokV1%2FdemoTokV2&access%5Ftoken=demoAccV3#sig=demoSigV4';
const Q_ONLY = '?token=demoOnlyV1%2FdemoOnlyV2&access%5Ftoken=demoOnlyV3#sig=demoOnlyV4';

const ALL_SECRETS = [
  'demoUser01', 'demoPass01', BASIC_CRED, ONLY_USER,
  'demoEncUser', 'demoEncPass', ENC_CRED, 'demoEncUser:demoEncPass@1',
  'demoAcct03', 'demoCorp03', 'demoP@ssWord03', 'ssWord03', MULTI_AT_CRED,
  'demoTruncUserEnd', 'demoLongSecretWithoutAtEnd',
  'demoTruncUserMid', 'demoLongSecretWithoutAtMid',
  'demoTruncUserParen', 'demoLongSecretWithoutAtParen',
  'demoQUser04', 'demoQPass04', 'demoTokV1', 'demoTokV2', 'demoAccV3', 'demoSigV4', 'demoTokV1%2FdemoTokV2',
  'demoOnlyV1', 'demoOnlyV2', 'demoOnlyV3', 'demoOnlyV4', 'demoOnlyV1%2FdemoOnlyV2',
  'demoNullSyncSecret05', 'demoNullAsyncSecret06',
  'demoMixUser07', 'demoMixPass07', 'demoMixTok07', 'demoMixEnc08', 'demoMixTok08',
  'demoMixUser09', 'demoMixPass09', 'demoLongUser10', 'demoLongPass10', 'demoLongTok10',
] as const;

interface CredentialVariant {
  id: string;
  text: string;
  expectedSubstrings: readonly string[];
}

function assertNoSecrets(serialized: string, label: string): void {
  for (const secret of ALL_SECRETS) {
    expect(serialized, `${label} leaked "${secret}"`).not.toContain(secret);
  }
  expect(serialized, `${label} leaked [object Object]`).not.toContain('[object Object]');
}

function assertValidItems(items: readonly PluginDiagnosticItem[]): void {
  for (const item of items) {
    expect(typeof item.id).toBe('string');
    expect(item.id.length).toBeGreaterThan(0);
    expect(typeof item.label).toBe('string');
    expect(item.label.length).toBeGreaterThan(0);
    expect(typeof item.ok).toBe('boolean');
    expect(typeof item.detail).toBe('string');
    expect(item.detail.length).toBeLessThanOrEqual(MAX_DETAIL_LEN);
    if (item.severity !== undefined) expect(VALID_SEVERITIES.has(item.severity)).toBe(true);
  }
}

function createNullProtoSecret(secret: string, scheme: string): object {
  const obj = Object.create(null) as Record<string, unknown>;
  obj.password = secret;
  obj.proxy = `${scheme}://u:${secret}@${HOST_PORT}`;
  return obj;
}

describe('CoreCapabilityRegistry proxy URL redaction', () => {
  it('redacts credentials across all 6 proxy schemes plus ws/wss/ftp for sync throws, async rejects, and normal detail', async () => {
    const registry = new CoreCapabilityRegistry();
    for (const scheme of ALL_SCHEMES) {
      const url = `${scheme}://${BASIC_CRED}@${HOST_PORT}`;
      const errMsg = `无法通过代理 ${url} 访问 Google`;
      const okDetail = `WSL2 已通过自定义代理连通 Google（${url}）`;
      registry.registerDiagnostic(`proto.sync-${scheme}`, () => { throw new Error(errMsg); });
      registry.registerDiagnostic(`proto.async-${scheme}`, async () => Promise.reject(new Error(errMsg)));
      registry.registerDiagnostic(`proto.detail-${scheme}`, () => [
        { id: 'status', label: `${scheme} 代理（${url}）`, ok: true, severity: 'ok', detail: okDetail },
      ]);
    }

    const items = await registry.collectDiagnostics();
    assertNoSecrets(JSON.stringify(items), 'all-schemes');
    assertValidItems(items);
    expect(items).toHaveLength(ALL_SCHEMES.length * 3);

    for (const scheme of ALL_SCHEMES) {
      const redactedUrl = `${scheme}://[REDACTED]@${HOST_PORT}`;
      const syncItem = items.find((c) => c.id === `proto.sync-${scheme}:diagnostic-error`);
      const asyncItem = items.find((c) => c.id === `proto.async-${scheme}:diagnostic-error`);
      const detailItem = items.find((c) => c.id === `proto.detail-${scheme}:status`);

      expect(syncItem).toMatchObject({ ok: false, severity: 'warning' });
      expect(syncItem?.detail).toContain(`无法通过代理 ${redactedUrl} 访问 Google`);
      expect(asyncItem).toMatchObject({ ok: false, severity: 'warning' });
      expect(asyncItem?.detail).toContain(`无法通过代理 ${redactedUrl} 访问 Google`);
      expect(detailItem).toMatchObject({ ok: true, severity: 'ok' });
      expect(detailItem?.label).toBe(`${scheme} 代理（${redactedUrl}）`);
      expect(detailItem?.detail).toBe(`WSL2 已通过自定义代理连通 Google（${redactedUrl}）`);
    }
  });

  it('redacts user:pass, username-only, percent-encoded, multi-@, truncated no-@, and encoded query/fragment variants', async () => {
    const registry = new CoreCapabilityRegistry();
    const variants: readonly CredentialVariant[] = [
      {
        id: 'user-pass',
        text: `无法通过代理 socks5h://${BASIC_CRED}@${HOST_PORT} 访问 Google`,
        expectedSubstrings: [`socks5h://[REDACTED]@${HOST_PORT}`, '无法通过代理', '访问 Google'],
      },
      {
        id: 'user-only',
        text: `无法通过代理 socks5://${ONLY_USER}@${HOST_PORT} 访问 Google`,
        expectedSubstrings: [`socks5://[REDACTED]@${HOST_PORT}`, '无法通过代理', '访问 Google'],
      },
      {
        id: 'percent-encoded',
        text: `无法通过代理 socks4a://${ENC_CRED}@${HOST_PORT} 访问 Google`,
        expectedSubstrings: [`socks4a://[REDACTED]@${HOST_PORT}`, '无法通过代理', '访问 Google'],
      },
      {
        id: 'multi-at',
        text: `无法通过代理 http://${MULTI_AT_CRED}@${HOST_PORT} 访问 Google`,
        expectedSubstrings: [`http://[REDACTED]@${HOST_PORT}`, '无法通过代理', '访问 Google'],
      },
      {
        id: 'truncated-end',
        text: `代理异常 socks5h://${TRUNC_END}`,
        expectedSubstrings: ['代理异常', 'socks5h://[REDACTED]'],
      },
      {
        id: 'truncated-mid',
        text: `无法通过代理 socks5h://${TRUNC_MID} 访问 Google`,
        expectedSubstrings: ['无法通过代理', 'socks5h://[REDACTED]', '访问 Google'],
      },
      {
        id: 'truncated-paren',
        text: `WSL2 已通过自定义代理连通 Google（socks5h://${TRUNC_PAREN}）`,
        expectedSubstrings: ['WSL2 已通过自定义代理连通 Google（', 'socks5h://[REDACTED]', '）'],
      },
      {
        id: 'cred-plus-query',
        text: `无法通过代理 socks5://demoQUser04:demoQPass04@${HOST_PORT}${Q_FULL} 访问 Google`,
        expectedSubstrings: [
          `socks5://[REDACTED]@${HOST_PORT}?token=[REDACTED]&access%5Ftoken=[REDACTED]#sig=[REDACTED]`,
          '访问 Google',
        ],
      },
      {
        id: 'query-only',
        text: `WSL2 已通过自定义代理连通 Google（https://${HOST_PORT}/check${Q_ONLY}）`,
        expectedSubstrings: [
          `https://${HOST_PORT}/check?token=[REDACTED]&access%5Ftoken=[REDACTED]#sig=[REDACTED]）`,
        ],
      },
    ];

    for (const v of variants) {
      registry.registerDiagnostic(`var.sync-${v.id}`, () => { throw new Error(v.text); });
      registry.registerDiagnostic(`var.async-${v.id}`, async () => Promise.reject(new Error(v.text)));
      registry.registerDiagnostic(`var.detail-${v.id}`, () => [
        { id: 'info', label: `检查 ${v.id}`, ok: true, severity: 'ok', detail: v.text },
      ]);
    }
    registry.registerDiagnostic('var.long-tail', () => {
      throw new Error(`${'x'.repeat(235)} socks5h://demoLongUser10:demoLongPass10@${HOST_PORT}?token=demoLongTok10`);
    });

    const items = await registry.collectDiagnostics();
    assertNoSecrets(JSON.stringify(items), 'credential-variants');
    assertValidItems(items);
    expect(items).toHaveLength(variants.length * 3 + 1);

    for (const v of variants) {
      const syncItem = items.find((c) => c.id === `var.sync-${v.id}:diagnostic-error`);
      const asyncItem = items.find((c) => c.id === `var.async-${v.id}:diagnostic-error`);
      const detailItem = items.find((c) => c.id === `var.detail-${v.id}:info`);
      expect(syncItem).toMatchObject({ ok: false, severity: 'warning' });
      expect(asyncItem).toMatchObject({ ok: false, severity: 'warning' });
      expect(detailItem).toMatchObject({ ok: true, severity: 'ok' });
      for (const expected of v.expectedSubstrings) {
        expect(syncItem?.detail, `sync ${v.id}`).toContain(expected);
        expect(asyncItem?.detail, `async ${v.id}`).toContain(expected);
        expect(detailItem?.detail, `detail ${v.id}`).toContain(expected);
      }
    }
    const longItem = items.find((c) => c.id === 'var.long-tail:diagnostic-error');
    expect(longItem).toMatchObject({ ok: false, severity: 'warning' });
    expect(longItem?.detail.length).toBeLessThanOrEqual(MAX_DETAIL_LEN);
  });

  it('preserves credential-free URLs and Chinese prompts without false redaction', async () => {
    const registry = new CoreCapabilityRegistry();
    const keptCases: readonly { id: string; detail: string; isError: boolean }[] = [
      { id: 'status-ok', detail: '健康检查通过：https://status.example.invalid/health', isError: false },
      { id: 'socks-ok', detail: 'WSL2 已通过自定义代理连通 Google（socks5h://localhost:7890）', isError: false },
      { id: 'http-ok', detail: '本机代理可达：http://127.0.0.1:7890/status', isError: false },
      { id: 'ipv6-ok', detail: 'IPv6 代理正常：socks5://[::1]:7890', isError: false },
      { id: 'socks-err', detail: '无法通过代理 socks5h://localhost:7890 访问 Google', isError: true },
      { id: 'status-err', detail: '无法访问状态端点 https://status.example.invalid/health', isError: true },
    ];

    for (const tc of keptCases) {
      if (tc.isError) {
        registry.registerDiagnostic(`keep.${tc.id}`, () => { throw new Error(tc.detail); });
      } else {
        registry.registerDiagnostic(`keep.${tc.id}`, () => [
          { id: 'ok', label: `正常项 ${tc.id}`, ok: true, severity: 'ok', detail: tc.detail },
        ]);
      }
    }

    const items = await registry.collectDiagnostics();
    assertValidItems(items);
    expect(items).toHaveLength(keptCases.length);
    for (const tc of keptCases) {
      const targetId = tc.isError ? `keep.${tc.id}:diagnostic-error` : `keep.${tc.id}:ok`;
      const item = items.find((c) => c.id === targetId);
      expect(item?.ok).toBe(!tc.isError);
      expect(item?.severity).toBe(tc.isError ? 'warning' : 'ok');
      expect(item?.detail).toBe(tc.detail);
      expect(item?.detail).not.toContain('[REDACTED]');
    }
  });

  it('isolates mixed healthy items, sync/async null-proto objects, and credential-bearing SOCKS errors with zero leakage', async () => {
    const registry = new CoreCapabilityRegistry();
    const healthyItem: PluginDiagnosticItem = {
      id: 'healthy:ok', label: '健康项', ok: true, severity: 'ok',
      detail: '状态端点正常：https://status.example.invalid/health',
    };
    const healthySocksItem: PluginDiagnosticItem = {
      id: 'healthy-socks:ok', label: '无密代理', ok: true, severity: 'ok',
      detail: 'WSL2 已通过自定义代理连通 Google（socks5h://localhost:7890）',
    };

    registry.registerDiagnostic('healthy', () => [healthyItem]);
    registry.registerDiagnostic('healthy', () => { throw createNullProtoSecret('demoNullSyncSecret05', 'socks5h'); });
    registry.registerDiagnostic('healthy-socks', async () => [healthySocksItem]);
    registry.registerDiagnostic('sync-null', () => { throw createNullProtoSecret('demoNullSyncSecret05', 'socks5'); });
    registry.registerDiagnostic('async-null', async () => Promise.reject(createNullProtoSecret('demoNullAsyncSecret06', 'socks4a')));
    registry.registerDiagnostic('socks-sync', () => {
      throw new Error('无法通过代理 socks5h://demoMixUser07:demoMixPass07@localhost:7890?token=demoMixTok07 访问 Google');
    });
    registry.registerDiagnostic('socks-async', async () =>
      Promise.reject(new Error('无法通过代理 socks4a://demoMixEnc08%3A1@localhost:7890?access%5Ftoken=demoMixTok08 访问 Google')),
    );
    registry.registerDiagnostic('socks-detail', () => [{
      id: 'detail', label: '代理详情', ok: true, severity: 'ok',
      detail: 'WSL2 已通过自定义代理连通 Google（socks5://demoMixUser09:demoMixPass09@localhost:7890）',
    }]);

    const items = await registry.collectDiagnostics();
    assertNoSecrets(JSON.stringify(items), 'mixed-isolation');
    assertValidItems(items);
    expect(items).toHaveLength(8);
    expect(items.find((c) => c.id === 'healthy:ok')).toEqual(healthyItem);
    expect(items.find((c) => c.id === 'healthy-socks:ok')).toEqual(healthySocksItem);
    expect(items.find((c) => c.id === 'socks-detail:detail')).toEqual({
      id: 'socks-detail:detail', label: '代理详情', ok: true, severity: 'ok',
      detail: 'WSL2 已通过自定义代理连通 Google（socks5://[REDACTED]@localhost:7890）',
    });

    for (const warnId of [
      'healthy:diagnostic-error', 'sync-null:diagnostic-error', 'async-null:diagnostic-error',
      'socks-sync:diagnostic-error', 'socks-async:diagnostic-error',
    ]) {
      const warn = items.find((c) => c.id === warnId);
      expect(warn, `missing warning ${warnId}`).toMatchObject({ ok: false, severity: 'warning' });
      expect(warn?.detail.length).toBeGreaterThan(0);
    }
    expect(items.find((c) => c.id === 'socks-sync:diagnostic-error')?.detail).toContain(
      '无法通过代理 socks5h://[REDACTED]@localhost:7890?token=[REDACTED] 访问 Google',
    );
    expect(items.find((c) => c.id === 'socks-async:diagnostic-error')?.detail).toContain(
      '无法通过代理 socks4a://[REDACTED]@localhost:7890?access%5Ftoken=[REDACTED] 访问 Google',
    );
  });
});
