import type { PluginContext } from './plugin.js';

export function readTrainingSecrets(ctx: PluginContext): string[] {
  const values: string[] = [];
  for (const key of ['hfToken', 'civitaiToken', 'modelscopeToken']) {
    try {
      const value = ctx.settings?.getCore?.<string>(key, '');
      if (typeof value === 'string' && value.trim().length >= 4) values.push(value);
    } catch { /* settings may be unavailable during recovery */ }
  }
  return values;
}

export function isSafeArtifactPathForRecord(value: string, secrets: SecretInputList): boolean {
  if (redactManifestText(value, secrets) !== value || value.includes(MANIFEST_REDACTION_PLACEHOLDER)) return false;
  try {
    const decoded = decodeURIComponent(value);
    return redactManifestText(decoded, secrets) === decoded;
  } catch { return true; }
}

export const MANIFEST_REDACTION_PLACEHOLDER = '[REDACTED]';
export type SecretInputList = readonly (string | null | undefined)[];

export interface RunManifestArtifactEntry { file: string; bytes: number; sha256: string; }

export interface RunManifestV2 {
  schemaVersion: 2;
  runId: string; jobName: string; profileId: string; engineId: string; engineRef: string;
  datasetName: string; completedSteps: number; finalLoss: number | null;
  config: Record<string, unknown>; artifacts: RunManifestArtifactEntry[]; deliveredAt: string;
}

export interface BuildRunManifestInput {
  runId: string; jobName: string; profileId: string; engineId: string; engineRef?: string | null;
  datasetName: string; completedSteps: number; finalLoss?: number | null;
  config?: Record<string, unknown> | null; artifacts: readonly RunManifestArtifactEntry[];
  deliveredAt?: string | Date; secrets?: SecretInputList;
}

const MAX_DEPTH = 20;
const AUDIT_ERR_PREFIX = 'run_manifest.json 脱敏审计失败';
const STRIPPED_INTERNAL_KEYS: ReadonlySet<string> = new Set([
  '__proto__', 'constructor', 'prototype', '__stelaxisResumeInputFingerprint', 'resumeInputFingerprint',
  '__stelaxisSmokeProbeId', '_idempotencyKey', 'remoteSecretsPath', 'smokeSecretsPath',
]);
const INTERNAL_TEMP_KEY_RE = /^(?:__(?:stelaxis|internal|tmp|temp)|_(?:tmp|temp|internal))/i;
const SAFE_ML_TOKEN_KEY_RE = /^(?:tokenizer(?:[_-].*|[A-Z].*)?|(?:max|min|keep|num|special)[_-]?tokens?(?:[_-].*|[A-Z].*)?|tokens?[_-]?(?:length|count|limit|warmup|dropout|sep).*|token(?:Length|Count|Limit|Warmup|Dropout|Sep).*)$/i;
const SENSITIVE_KEY_SEG_RE = /(?:^|[_-])(?:tokens?\d*|secrets?\d*|passwords?\d*|passwds?\d*|pwd|passphrase|cookies?\d*|credentials?|creds|authorization|bearer|auth_header|basic_auth|proxy_auth|api_?keys?\d*|access_?keys?\d*|private_?keys?\d*|secret_?keys?\d*|signing_?keys?\d*|session_?keys?\d*|encryption_?keys?\d*|ssh_?keys?\d*|client_?secret|webhook_?secret)(?:$|[_-])/;
const AUTH_EXACT_KEY_RE = /^(?:auth|x_auth)$/;
const KNOWN_TOKEN_RE = /(?:(?<![A-Za-z0-9_])(?:hf_[A-Za-z0-9_-]{4,}|civitai_[A-Za-z0-9_-]{4,}|ms_[A-Za-z0-9_-]{4,}|gh[pousr]_[A-Za-z0-9_-]{4,}|github_pat_[A-Za-z0-9_-]{4,}|sk_(?:live|test)_[A-Za-z0-9_-]{4,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9._-]{4,}|(?:AKIA|ASIA)[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*)|(?<![A-Za-z0-9_-])sk-(?:proj-)?[A-Za-z0-9_-]{4,})/g;
const URL_USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]{0,15}:\/\/)(?!\[REDACTED\]@)[^/\s?#"'<>\\]+@/g;
const QUERY_KEYS = 'token|access_?token|refresh_?token|id_?token|auth_?token|api_?key|apikey|secret|client_?secret|webhook_?secret|auth|authorization|key|sig|sign|signature|policy|key-pair-id|password|passwd|pwd|credential|awsaccesskeyid|googleaccessid|x-(?:amz|goog)-(?:signature|credential|security-token|api-key)';
const QUERY_SECRET_RE = new RegExp(`([?&]|%3f|%26)(${QUERY_KEYS})(=|%3d)(?:(?!%26|%23)[^&#\\s"'<>\\\\)\\]])*`, 'gi');
const COOKIE_HEADER_RE = /\b((?:set-)?cookie)\s*([:=])\s*(['"]?)(?!\s*\[REDACTED\])[^\s\r\n"'`\\<>}\]][^\r\n"'`\\<>}\]]*\3/gi;
const AUTH_HEADER_RE = /\b((?:proxy-)?authorization|x-(?:stelaxis-)?(?:webhook-secret|api-key|auth-token))\s*([:=])\s*(?!\s*['"]?(?:(?:Bearer|Basic|Token|ApiKey)\s+)?\[REDACTED\])(?:(Bearer|Basic|Token|ApiKey)\s+)?(['"]?)[^\s\r\n,;'"`\\<>}\]][^\r\n,;'"`\\<>}\]]*\4/gi;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+(?!\s*\[REDACTED\])[^\s,;'"`\\<>}\])]+/gi;
const CLI_SECRET_FLAG_RE = /(--(?:hf|civitai|modelscope|api|auth|access)?-?(?:token|api_?key|secret|password|cookie)\s+)(['"]?)(?!\s*\[REDACTED\])[^\s'"`\\<>}\])]+\2/gi;
const INLINE_SECRET_KV_RE = /(?<![A-Za-z0-9_])((?:(?:hf|civitai|modelscope|ms|gh|github|webhook|client|api|access|refresh|auth|proxy|session)[_-]?)?(?:token|api_?key|secret|password|passwd|passphrase|cookie))\s*([:=])\s*(['"]?)(?!\s*\[REDACTED\])[^\s,;'"`\\&<>}\])]+\3/gi;

const AUDIT_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: 'known_token', re: new RegExp(KNOWN_TOKEN_RE.source) },
  { label: 'url_userinfo', re: /[a-zA-Z][a-zA-Z0-9+.-]{0,15}:\/\/(?!\[REDACTED\]@)[^/\s?#"'<>\\]+@/ },
  { label: 'query_secret', re: new RegExp(`(?:[?&]|%3f|%26)(?:${QUERY_KEYS})(?:=|%3d)(?!\\[REDACTED\\])(?:(?!%26|%23)[^&#\\s"'<>\\\\)\\]])+`, 'i') },
  { label: 'cookie_header', re: /\b(?:set-)?cookie\s*:\s*(?!\s*['"]?\[REDACTED\])['"]?[^\s\r\n"'`\\<>}\]][^\r\n"'`\\<>}\]]*/i },
  { label: 'auth_header', re: /\b(?:(?:proxy-)?authorization|x-(?:stelaxis-)?(?:webhook-secret|api-key|auth-token))\s*:\s*(?!\s*['"]?(?:(?:Bearer|Basic|Token|ApiKey)\s+)?\[REDACTED\])['"]?[^\s\r\n,;'"`\\<>}\]]+/i },
  { label: 'bearer_or_basic', re: /\b(?:Bearer|Basic)\s+(?!\s*\[REDACTED\])[^\s,;'"`\\<>}\])]+/i },
  { label: 'inline_secret_kv', re: /(?<![A-Za-z0-9_])(?:(?:hf|civitai|modelscope|ms|gh|github|webhook|client|api|access|refresh|auth|proxy|session)[_-]?)?(?:token|api_?key|secret|password|passwd|passphrase|cookie)\s*=\s*(?!\s*['"]?\[REDACTED\])['"]?[^\s,;'"`\\&<>}\])]+/i },
];

const hasTokenPrefix = (s: string): boolean => { KNOWN_TOKEN_RE.lastIndex = 0; return KNOWN_TOKEN_RE.test(s); };
const isStrippedInternalKey = (key: string): boolean => STRIPPED_INTERNAL_KEYS.has(key) || INTERNAL_TEMP_KEY_RE.test(key);
const normalizeKey = (key: string): string => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-\s]+/g, '_').toLowerCase();

function isSensitiveKey(key: string, value?: unknown): boolean {
  if (SAFE_ML_TOKEN_KEY_RE.test(key)) return false;
  const norm = normalizeKey(key);
  return SENSITIVE_KEY_SEG_RE.test(norm) || (AUTH_EXACT_KEY_RE.test(norm) && typeof value !== 'boolean');
}

function normalizeSecrets(secrets: SecretInputList = []): string[] {
  const unique = new Set<string>();
  for (const raw of secrets) {
    if (typeof raw !== 'string') continue;
    const t = raw.trim();
    if (t.length >= 4 && t !== MANIFEST_REDACTION_PLACEHOLDER) unique.add(t);
  }
  return Array.from(unique).sort((a, b) => b.length - a.length);
}

function collectConfigSecrets(value: unknown, out: Set<string>, seen: Set<object>, depth = 0): void {
  if (depth > MAX_DEPTH || !value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  try {
    if (Array.isArray(value)) { for (const item of value) collectConfigSecrets(item, out, seen, depth + 1); return; }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if ((isSensitiveKey(k, v) || ('is_secret' in value && Boolean(value.is_secret) && k==='value')) && typeof v === 'string') {
        const t = v.trim();
        if (t.length >= 8 && t !== MANIFEST_REDACTION_PLACEHOLDER && !/^\d+$/.test(t)) {
          out.add(t);
          const body = t.replace(/^(?:Bearer|Basic|Token|ApiKey)\s+/i, '').trim();
          if (body.length >= 8 && !/^\d+$/.test(body)) out.add(body);
        }
      } else if (v && typeof v === 'object') collectConfigSecrets(v, out, seen, depth + 1);
    }
  } finally { seen.delete(value); }
}

export function redactManifestText(text: string, secrets: SecretInputList = []): string {
  let out = text;
  for (const sec of normalizeSecrets(secrets)) {
    out = out.split(sec).join(MANIFEST_REDACTION_PLACEHOLDER);
    const enc = encodeURIComponent(sec);
    if (enc !== sec && enc.length >= 4) out = out.split(enc).join(MANIFEST_REDACTION_PLACEHOLDER);
  }
  return out
    .replace(URL_USERINFO_RE, `$1${MANIFEST_REDACTION_PLACEHOLDER}@`)
    .replace(QUERY_SECRET_RE, `$1$2$3${MANIFEST_REDACTION_PLACEHOLDER}`)
    .replace(COOKIE_HEADER_RE, `$1$2 $3${MANIFEST_REDACTION_PLACEHOLDER}$3`)
    .replace(AUTH_HEADER_RE, (_m, h: string, sep: string, scheme?: string, q?: string) =>
      `${h}${sep} ${scheme ? `${scheme} ` : ''}${q ?? ''}${MANIFEST_REDACTION_PLACEHOLDER}${q ?? ''}`)
    .replace(AUTH_SCHEME_RE, `$1 ${MANIFEST_REDACTION_PLACEHOLDER}`)
    .replace(CLI_SECRET_FLAG_RE, `$1$2${MANIFEST_REDACTION_PLACEHOLDER}$2`)
    .replace(INLINE_SECRET_KV_RE, (_m, k: string, sep: string, q: string) =>
      hasTokenPrefix(k) ? MANIFEST_REDACTION_PLACEHOLDER : `${k}${sep}${q}${MANIFEST_REDACTION_PLACEHOLDER}${q}`)
    .replace(KNOWN_TOKEN_RE, MANIFEST_REDACTION_PLACEHOLDER);
}

function redactValue(value: unknown, secrets: readonly string[], seen: Set<object>, depth: number): unknown {
  if (depth > MAX_DEPTH) return '[TRUNCATED]';
  if (typeof value === 'string') return redactManifestText(value, secrets);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean' || value === null) return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value instanceof URL || value instanceof RegExp || value instanceof Error) return redactManifestText(String(value), secrets);
  if (typeof value !== 'object') return undefined;
  if ('is_secret' in value && (value.is_secret===true||value.is_secret===1))return MANIFEST_REDACTION_PLACEHOLDER;
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : redactValue(item, secrets, seen, depth + 1)));
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (isStrippedInternalKey(key)||['__proto__','constructor','prototype'].includes(key)) continue;
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      const keyLeaks = hasTokenPrefix(key) || secrets.some((s) => key.includes(s));
      if (isSensitiveKey(key, v) || keyLeaks) {
        if (!keyLeaks && v !== null && v !== '') out[key] = MANIFEST_REDACTION_PLACEHOLDER;
        continue;
      }
      const cleaned = redactValue(v, secrets, seen, depth + 1);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    return out;
  } finally { seen.delete(value); }
}

export function redactManifestConfig(
  rawConfig: Record<string, unknown> | null | undefined,
  secrets: SecretInputList = [],
): Record<string, unknown> {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) return {};
  const merged = new Set<string>(normalizeSecrets(secrets));
  collectConfigSecrets(rawConfig, merged, new Set<object>());
  const secretList = Array.from(merged).sort((a, b) => b.length - a.length);
  const res = redactValue(rawConfig, secretList, new Set<object>(), 0);
  return res && typeof res === 'object' && !Array.isArray(res) ? (res as Record<string, unknown>) : {};
}

function auditRawText(text: string, secrets: readonly string[]): void {
  for (const sec of secrets) {
    const enc = encodeURIComponent(sec), esc = JSON.stringify(sec).slice(1, -1);
    if (text.includes(sec) || (enc !== sec && text.includes(enc)) || (esc !== sec && text.includes(esc))) {
      throw new Error(`${AUDIT_ERR_PREFIX}：检测到运行时密钥原文残留（runtime_secret）`);
    }
  }
  for (const { label, re } of AUDIT_PATTERNS) {
    if (re.test(text)) throw new Error(`${AUDIT_ERR_PREFIX}：检测到疑似密钥残留（${label}）`);
  }
}

function auditParsedNode(node: unknown, secrets: readonly string[], depth = 0): void {
  if (depth > MAX_DEPTH + 4 || node === null || node === undefined) return;
  if (typeof node === 'string') { auditRawText(node, secrets); return; }
  if (typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) auditParsedNode(item, secrets, depth + 1); return; }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    auditRawText(k, secrets);
    if (isSensitiveKey(k, v)) {
      if (v !== null && v !== '' && v !== MANIFEST_REDACTION_PLACEHOLDER) {
        throw new Error(`${AUDIT_ERR_PREFIX}：检测到未脱敏敏感字段（sensitive_key）`);
      }
      continue;
    }
    auditParsedNode(v, secrets, depth + 1);
  }
}

export function assertManifestNoSecrets(jsonText: string, secrets: SecretInputList = []): void {
  if (typeof jsonText !== 'string') throw new Error(`${AUDIT_ERR_PREFIX}：清单内容非字符串`);
  const normalized = normalizeSecrets(secrets);
  auditRawText(jsonText, normalized);
  try {
    auditParsedNode(JSON.parse(jsonText) as unknown, normalized);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith(AUDIT_ERR_PREFIX)) throw err;
  }
}

export function buildAndSerializeRunManifest(input: BuildRunManifestInput): { manifest: RunManifestV2; json: string } {
  const deliveredAt = input.deliveredAt instanceof Date ? input.deliveredAt.toISOString()
    : typeof input.deliveredAt === 'string' && input.deliveredAt.trim() ? input.deliveredAt.trim() : new Date().toISOString();
  const completedSteps = typeof input.completedSteps === 'number' && Number.isFinite(input.completedSteps) && input.completedSteps >= 0
    ? Math.round(input.completedSteps) : 0;
  const finalLoss = typeof input.finalLoss === 'number' && Number.isFinite(input.finalLoss) ? input.finalLoss : null;
  const artifacts: RunManifestArtifactEntry[] = input.artifacts.map((e) => ({
    file: e.file.replace(/\\/g, '/').replace(/^\.\//, '').trim(),
    bytes: typeof e.bytes === 'number' && Number.isFinite(e.bytes) && e.bytes >= 0 ? Math.round(e.bytes) : 0,
    sha256: e.sha256.trim().toLowerCase(),
  }));
  const manifest: RunManifestV2 = {
    schemaVersion: 2, runId: input.runId.trim(), jobName: input.jobName.trim(),
    profileId: input.profileId.trim(), engineId: input.engineId.trim(),
    engineRef: typeof input.engineRef === 'string' && input.engineRef.trim() ? input.engineRef.trim() : 'unknown',
    datasetName: input.datasetName.trim(), completedSteps, finalLoss,
    config: redactManifestConfig(input.config, input.secrets), artifacts, deliveredAt,
  };
  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  assertManifestNoSecrets(json, input.secrets);
  return { manifest, json };
}

export interface RunManifestV3 extends Omit<RunManifestV2,'schemaVersion'|'profileId'|'datasetName'> {
  schemaVersion:3;
  mode:'engine'|'script';
  modelPackId:string;
  datasetNames:string[];
  engineVersion:string;
  modelPackVersion:string;
}
export function serializeDelivery(input:BuildRunManifestInput){
  const base=buildAndSerializeRunManifest(input);
  if(input.engineId!=='stelaxis.training-engine')return base;
  const {profileId,datasetName,...common}=base.manifest;
  const cfg=common.config;
  const data=Array.isArray(cfg.datasetNames)?cfg.datasetNames.filter((k):k is string=>typeof k==='string'&&!!k.trim()):[];
  const manifest:RunManifestV3={
    ...common,schemaVersion:3,mode:cfg.mode==='script'?'script':'engine',
    modelPackId:typeof cfg.modelPackId==='string'?cfg.modelPackId:profileId,datasetNames:data.length?data:[datasetName],
    engineVersion:typeof cfg.engineVersion==='string'?cfg.engineVersion:common.engineRef,
    modelPackVersion:typeof cfg.modelPackVersion==='string'?cfg.modelPackVersion:'unknown',
  };
  const json=JSON.stringify(manifest,null,2)+'\n';
  assertManifestNoSecrets(json,input.secrets);
  return {manifest,json};
}
