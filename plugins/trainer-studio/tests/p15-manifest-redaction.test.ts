import { describe, expect, it } from 'vitest';
import {
  assertManifestNoSecrets,
  buildAndSerializeRunManifest,
  MANIFEST_REDACTION_PLACEHOLDER,
  redactManifestConfig,
  redactManifestText,
  type BuildRunManifestInput,
} from '../src/manifestRedaction.js';

const SAMPLE_SHA256 = 'a'.repeat(64);
const SAMPLE_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyIsImlhdCI6MTczNTEyMzQ1Nn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

const SECRETS = {
  hf: 'hf_RealSecretToken9988776655',
  civitai: 'civitai_LiveSecretToken445566',
  modelscope: 'ms_ModelScopeSecret112233',
  ghp: 'ghp_GitHubPersonalToken778899',
  ghPat: 'github_pat_11AABBCCDDEEFF001122',
  sk: 'sk-proj-OpenAiSecretKey889900',
  skLive: 'sk_live_StripeSecretKey556677',
  google: 'AIzaSyD-1234567890abcdefXYZ',
  oauth: 'ya29.a0AfH6SMBxSecretOAuth9988',
  aws: 'AKIAIOSFODNN7EXAMPLE',
  basicCred: 'dXNlcjpzdXBlcl9zZWNyZXRfcGFzcw==',
  bearerRaw: 'opaque_bearer_secret_value_001',
  cookieVal: 'stelaxis_session=abc123secret; csrf_token=xyz987secret',
  urlPass: 's3cr3tPassWord99',
  queryTok: 'qtok_secret_888999',
  queryKey: 'qkey_secret_666777',
  runtimeOpaque: 'customOpaqueRuntimeSecret!@#42',
  inlineConfigOpaque: 'nestedOpaqueCredentialOnlyInConfig99',
};

function makeBaseInput(overrides: Partial<BuildRunManifestInput> = {}): BuildRunManifestInput {
  return {
    runId: 'run_p15_manifest_01',
    jobName: 'anima_style_v1',
    profileId: 'anima',
    engineId: 'stelaxis.engine-headless-lora',
    engineRef: '7e1bc5e90a1b2c3d4e5f',
    datasetName: 'my_chars_ds',
    completedSteps: 2000,
    finalLoss: 0.0342,
    config: {
      steps: 2000,
      seed: 0,
      disableSampling: false,
      cacheTextEmbeddings: false,
      gradientCheckpointing: false,
      max_token_length: 225,
      keep_tokens: 1,
      tokenizerPath: 'openai/clip-vit-large-patch14',
      samplePrompts: ['1girl, anime portrait, desk-style lighting, mask-v2025'],
    },
    artifacts: [
      { file: 'anima_style_v1.safetensors', bytes: 152_043_520, sha256: SAMPLE_SHA256 },
      { file: 'samples\\step_2000.png', bytes: 42_100, sha256: 'B'.repeat(64) },
      { file: './train.log', bytes: 18_432, sha256: 'c'.repeat(64) },
    ],
    deliveredAt: '2026-12-25T16:00:00.000Z',
    ...overrides,
  };
}

describe('P15 manifestRedaction — deep config redaction, Schema v2 & zero-secret audit', () => {
  it('builds strict Vol 6 Schema v2 manifest and preserves legitimate zero/false/ML fields', () => {
    const { manifest, json } = buildAndSerializeRunManifest(makeBaseInput());

    expect(manifest.schemaVersion).toBe(2);
    expect(Object.keys(manifest).sort()).toEqual([
      'artifacts', 'completedSteps', 'config', 'datasetName', 'deliveredAt', 'engineId',
      'engineRef', 'finalLoss', 'jobName', 'profileId', 'runId', 'schemaVersion',
    ]);
    expect(manifest.runId).toBe('run_p15_manifest_01');
    expect(manifest.jobName).toBe('anima_style_v1');
    expect(manifest.profileId).toBe('anima');
    expect(manifest.engineId).toBe('stelaxis.engine-headless-lora');
    expect(manifest.engineRef).toBe('7e1bc5e90a1b2c3d4e5f');
    expect(manifest.datasetName).toBe('my_chars_ds');
    expect(manifest.completedSteps).toBe(2000);
    expect(manifest.finalLoss).toBe(0.0342);
    expect(manifest.deliveredAt).toBe('2026-12-25T16:00:00.000Z');
    expect(manifest.config.seed).toBe(0);
    expect(manifest.config.disableSampling).toBe(false);
    expect(manifest.config.cacheTextEmbeddings).toBe(false);
    expect(manifest.config.gradientCheckpointing).toBe(false);
    expect(manifest.config.max_token_length).toBe(225);
    expect(manifest.config.keep_tokens).toBe(1);
    expect(manifest.config.tokenizerPath).toBe('openai/clip-vit-large-patch14');
    expect(manifest.config.samplePrompts).toEqual(['1girl, anime portrait, desk-style lighting, mask-v2025']);
    expect(manifest.artifacts).toEqual([
      { file: 'anima_style_v1.safetensors', bytes: 152_043_520, sha256: SAMPLE_SHA256 },
      { file: 'samples/step_2000.png', bytes: 42_100, sha256: 'b'.repeat(64) },
      { file: 'train.log', bytes: 18_432, sha256: 'c'.repeat(64) },
    ]);
    expect(json.endsWith('\n')).toBe(true);
    expect(json).not.toContain('\r');
    expect(() => assertManifestNoSecrets(json)).not.toThrow();
  });

  it('deep-copies and redacts all nested secret keys, headers, URLs, cookies, tokens & runtime secrets while stripping internal keys', () => {
    const rawConfig: Record<string, unknown> = {
      jobName: 'anima_style_v1',
      steps: 2000,
      seed: 0,
      hfToken: SECRETS.hf,
      hf_token: SECRETS.hf,
      civitaiToken: SECRETS.civitai,
      civitai_token: SECRETS.civitai,
      modelscopeToken: SECRETS.modelscope,
      ms_token: SECRETS.modelscope,
      apiKey: 'plain_api_key_value_999',
      webhookSecret: 'whsec_plain_secret_123',
      password: SECRETS.inlineConfigOpaque,
      __stelaxisResumeInputFingerprint: { size: 1024, sha256: SAMPLE_SHA256, baseName: 'prev.safetensors' },
      resumeInputFingerprint: { size: 1024, sha256: SAMPLE_SHA256, baseName: 'prev.safetensors' },
      __stelaxisSmokeProbeId: 'smoke-probe-123',
      _idempotencyKey: 'idem-001',
      remoteSecretsPath: '/content/runs/r1/secrets.env',
      smokeSecretsPath: '/content/runs/r1/smoke_secrets.env',
      _tmpScratch: 'drop-me',
      extraConfig: {
        loraRank: 32,
        headers: {
          Authorization: `Bearer ${SECRETS.bearerRaw}`,
          'Proxy-Authorization': `Basic ${SECRETS.basicCred}`,
          Cookie: SECRETS.cookieVal,
          'Set-Cookie': 'sid=secret_set_cookie_val; HttpOnly',
          'X-Api-Key': 'x_api_key_secret_777',
          'X-Webhook-Secret': 'x_wh_secret_888',
          'Content-Type': 'application/json',
        },
        nestedUrls: [
          `https://alice:${SECRETS.urlPass}@models.example.com/anima.safetensors?token=${SECRETS.queryTok}&api_key=${SECRETS.queryKey}&rev=main`,
          `https://${SECRETS.hf}@huggingface.co/org/repo/resolve/main/model.safetensors`,
          `https://redirect.example.com/dl?next=https%3A%2F%2Fcdn.example.com%2Fm%3Ftoken%3D${SECRETS.queryTok}%26ok%3D1`,
        ],
        cliCommands: [
          `HF_TOKEN=${SECRETS.hf} CIVITAI_TOKEN=${SECRETS.civitai} python train.py --api-key ${SECRETS.sk}`,
          `curl -H "Authorization: Bearer ${SECRETS.bearerRaw}" -H "Cookie: ${SECRETS.cookieVal}" https://example.com`,
          `curl -H "Authorization: Basic ${SECRETS.basicCred}" https://example.com`,
          `hf_token=${SECRETS.hf} ms_token=${SECRETS.modelscope}`,
        ],
        mixedTokens: [
          SECRETS.hf, SECRETS.civitai, SECRETS.modelscope, SECRETS.ghp, SECRETS.ghPat,
          SECRETS.sk, SECRETS.skLive, SECRETS.google, SECRETS.oauth, SECRETS.aws, SAMPLE_JWT,
        ],
        deepObj: {
          level2: {
            level3: {
              runtimeRaw: `prefix_${SECRETS.runtimeOpaque}_suffix`,
              runtimeEncoded: `https://example.com/cb?opaque=${encodeURIComponent(SECRETS.runtimeOpaque)}`,
              echoedPassword: `fallback=${SECRETS.inlineConfigOpaque}`,
              safeFlag: false,
            },
          },
        },
      },
    };

    const originalSnapshot = structuredClone(rawConfig);
    const runtimeSecrets = [SECRETS.runtimeOpaque, SECRETS.hf, SECRETS.civitai, SECRETS.bearerRaw];

    const { manifest, json } = buildAndSerializeRunManifest(
      makeBaseInput({ config: rawConfig, secrets: runtimeSecrets }),
    );

    // Input rawConfig must never be mutated (deep copy guarantee)
    expect(rawConfig).toEqual(originalSnapshot);

    // Internal temporary keys stripped
    for (const strippedKey of [
      '__stelaxisResumeInputFingerprint', 'resumeInputFingerprint', '__stelaxisSmokeProbeId', '_idempotencyKey',
      'remoteSecretsPath', 'smokeSecretsPath', '_tmpScratch', 'hf_token', 'civitai_token', 'ms_token',
    ]) {
      expect(strippedKey in manifest.config).toBe(false);
    }

    // Safe nested fields retained
    const extra = manifest.config.extraConfig as Record<string, unknown>;
    expect(extra.loraRank).toBe(32);
    const headers = extra.headers as Record<string, unknown>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers.Authorization).toBe(MANIFEST_REDACTION_PLACEHOLDER);
    expect(headers.Cookie).toBe(MANIFEST_REDACTION_PLACEHOLDER);

    // 100% zero secret leakage across serialized JSON
    const allForbidden = [
      ...Object.values(SECRETS), encodeURIComponent(SECRETS.runtimeOpaque), SAMPLE_JWT,
      'plain_api_key_value_999', 'whsec_plain_secret_123', 'secret_set_cookie_val',
      'x_api_key_secret_777', 'x_wh_secret_888', 'stelaxis_session=abc123secret', 'csrf_token=xyz987secret',
    ];
    for (const secret of allForbidden) {
      expect(json, `leaked secret fragment`).not.toContain(secret);
    }

    // Regex assertions matching Vol 6 & P15 contract
    expect(/hf_[A-Za-z0-9_-]{4,}/.test(json)).toBe(false);
    expect(/civitai_[A-Za-z0-9_-]{4,}/.test(json)).toBe(false);
    expect(/ms_[A-Za-z0-9_-]{4,}/.test(json)).toBe(false);
    expect(/ghp_[A-Za-z0-9_-]{4,}/.test(json)).toBe(false);
    expect(/(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{4,}/.test(json)).toBe(false);
    expect(/\bBearer\s+(?!\[REDACTED\])/i.test(json)).toBe(false);
    expect(/\bBasic\s+(?!\[REDACTED\])/i.test(json)).toBe(false);
    expect(() => assertManifestNoSecrets(json, runtimeSecrets)).not.toThrow();
  });

  it('handles circular references, URL/Date objects and special values without crashing', () => {
    const cyclic: Record<string, unknown> = {
      modelUrl: new URL(`https://user:${SECRETS.urlPass}@cdn.example.com/w.safetensors?token=${SECRETS.queryTok}`),
      createdAt: new Date('2026-12-25T10:00:00.000Z'),
      badNum: Number.NaN,
      okZero: 0,
    };
    cyclic.self = cyclic;

    const redacted = redactManifestConfig(cyclic);
    expect(redacted.self).toBe('[CIRCULAR]');
    expect(redacted.modelUrl).toBe('https://[REDACTED]@cdn.example.com/w.safetensors?token=[REDACTED]');
    expect(redacted.createdAt).toBe('2026-12-25T10:00:00.000Z');
    expect(redacted.badNum).toBeNull();
    expect(redacted.okZero).toBe(0);
    expect(() => assertManifestNoSecrets(JSON.stringify(redacted))).not.toThrow();
  });

  it('assertManifestNoSecrets blocks every unredacted secret pattern and never echoes raw secrets in errors', () => {
    const unredactedCases: Array<{ name: string; payload: string; secrets?: string[]; rawSecret: string }> = [
      { name: 'hf_ token', payload: JSON.stringify({ note: SECRETS.hf }), rawSecret: SECRETS.hf },
      { name: 'civitai_ token', payload: JSON.stringify({ note: SECRETS.civitai }), rawSecret: SECRETS.civitai },
      { name: 'ms_ token', payload: JSON.stringify({ note: SECRETS.modelscope }), rawSecret: SECRETS.modelscope },
      { name: 'ghp_ token', payload: JSON.stringify({ note: SECRETS.ghp }), rawSecret: SECRETS.ghp },
      { name: 'github_pat_ token', payload: JSON.stringify({ note: SECRETS.ghPat }), rawSecret: SECRETS.ghPat },
      { name: 'sk- token', payload: JSON.stringify({ note: SECRETS.sk }), rawSecret: SECRETS.sk },
      { name: 'sk_live_ token', payload: JSON.stringify({ note: SECRETS.skLive }), rawSecret: SECRETS.skLive },
      { name: 'Google AIza token', payload: JSON.stringify({ note: SECRETS.google }), rawSecret: SECRETS.google },
      { name: 'Google ya29 token', payload: JSON.stringify({ note: SECRETS.oauth }), rawSecret: SECRETS.oauth },
      { name: 'AWS AKIA key', payload: JSON.stringify({ note: SECRETS.aws }), rawSecret: SECRETS.aws },
      { name: 'JWT token', payload: JSON.stringify({ note: SAMPLE_JWT }), rawSecret: SAMPLE_JWT },
      { name: 'Bearer header', payload: JSON.stringify({ note: `Bearer ${SECRETS.bearerRaw}` }), rawSecret: SECRETS.bearerRaw },
      { name: 'Basic header', payload: JSON.stringify({ note: `Basic ${SECRETS.basicCred}` }), rawSecret: SECRETS.basicCred },
      { name: 'Cookie inline header', payload: JSON.stringify({ note: `Cookie: ${SECRETS.cookieVal}` }), rawSecret: SECRETS.cookieVal },
      { name: 'Set-Cookie inline header', payload: JSON.stringify({ note: 'Set-Cookie: sid=leak_set_cookie_99' }), rawSecret: 'leak_set_cookie_99' },
      { name: 'URL userinfo user:pass', payload: JSON.stringify({ url: `https://bob:${SECRETS.urlPass}@example.com/m` }), rawSecret: SECRETS.urlPass },
      { name: 'URL userinfo single token', payload: JSON.stringify({ url: 'https://single_user_tok@example.com/m' }), rawSecret: 'single_user_tok' },
      { name: 'URL query token', payload: JSON.stringify({ url: `https://example.com/m?token=${SECRETS.queryTok}` }), rawSecret: SECRETS.queryTok },
      { name: 'URL percent-encoded query secret', payload: JSON.stringify({ url: `https://example.com/r?u=a%3Fapi_key%3D${SECRETS.queryKey}` }), rawSecret: SECRETS.queryKey },
      { name: 'Unredacted JSON Cookie key', payload: JSON.stringify({ config: { headers: { Cookie: 'sid=raw_json_cookie' } } }), rawSecret: 'raw_json_cookie' },
      { name: 'Unredacted JSON password key', payload: JSON.stringify({ config: { password: 'plain_password_123' } }), rawSecret: 'plain_password_123' },
      { name: 'Unicode-escaped hf_ token in JSON', payload: '{"note":"hf\\u005fescapedSecret123"}', rawSecret: 'escapedSecret123' },
      { name: 'Runtime opaque secret', payload: JSON.stringify({ note: SECRETS.runtimeOpaque }), secrets: [SECRETS.runtimeOpaque], rawSecret: SECRETS.runtimeOpaque },
      { name: 'Runtime URL-encoded secret', payload: JSON.stringify({ url: `https://e.com/?q=${encodeURIComponent(SECRETS.runtimeOpaque)}` }), secrets: [SECRETS.runtimeOpaque], rawSecret: encodeURIComponent(SECRETS.runtimeOpaque) },
    ];

    for (const tc of unredactedCases) {
      let thrown: Error | null = null;
      try {
        assertManifestNoSecrets(tc.payload, tc.secrets);
      } catch (err) {
        thrown = err instanceof Error ? err : new Error(String(err));
      }
      expect(thrown, `expected assertManifestNoSecrets to throw for ${tc.name}`).not.toBeNull();
      expect(thrown?.message).not.toContain(tc.rawSecret);
    }
  });

  it('blocks buildAndSerializeRunManifest when a top-level metadata field leaks a secret', () => {
    expect(() =>
      buildAndSerializeRunManifest(
        makeBaseInput({
          jobName: `leaked_${SECRETS.hf}`,
          secrets: [SECRETS.hf],
        }),
      ),
    ).toThrow(/脱敏审计失败/);

    expect(redactManifestText(`url https://u:p@host.io/x?token=${SECRETS.queryTok}`)).toBe(
      'url https://[REDACTED]@host.io/x?token=[REDACTED]',
    );
    const once = redactManifestText(`Cookie: ${SECRETS.cookieVal}\nAuthorization: Bearer ${SECRETS.bearerRaw}`);
    expect(redactManifestText(once)).toBe(once);
    expect(() => assertManifestNoSecrets(JSON.stringify({ note: 'Cookie:   [REDACTED]', headerLine: 'Authorization:  Bearer  [REDACTED]' }))).not.toThrow();
  });
});
