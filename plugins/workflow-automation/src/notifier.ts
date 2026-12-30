import { webhookDelivery } from './webhookDelivery.js';
import { createHmac } from 'node:crypto';
import type {
  ConcreteWebhookFormat,
  WebhookFormat,
  WebhookTransport,
  WebhookValidationResult,
  WorkflowNotificationEvent,
  WorkflowNotifierOptions,
  WorkflowNotifierPort,
} from './types.js';

const WEBHOOK_TIMEOUT_MS = 8_000;
const MAX_URL_LENGTH = 1024;
const MAX_ERROR_LENGTH = 200;
const BLOCKED_HOSTS = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback', 'metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data']);
const SENSITIVE_KEY_RE = /token|secret|password|passwd|api_?key|auth|cookie|credential/i;

const SENSITIVE_QUERY_RE =
  /([?&]|%3f|%26)(token|access_token|api_?key|secret|webhook_?secret|auth|authorization|sig|sign|signature|password|passwd|credential|client_secret)(=|%3d)[^&#\s"'<>]*/gi;
const URL_USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]{0,15}:\/\/)[^/\s@?#]+@/g;
const AUTH_HEADER_RE =
  /\b(authorization|proxy-authorization|x-webhook-secret|x-stelaxis-webhook-secret|cookie|set-cookie)\s*:\s*[^\r\n,;]+/gi;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const KV_SECRET_RE =
  /("(?:hf_token|civitai_?token|modelscope_?token|webhook_?secret|api_?key|access_?token|authorization|proxy-authorization|x-webhook-secret|x-stelaxis-webhook-secret|cookie|set-cookie|password|secret|token)"\s*:\s*")[^"]*(")/gi;
const ENV_SECRET_RE =
  /\b(HF_TOKEN|CIVITAI_TOKEN|MODELSCOPE_TOKEN|WEBHOOK_SECRET|webhookSecret|webhook_secret|API_KEY|apiKey|ACCESS_TOKEN|access_token|PASSWORD|password|secret|token)\s*=\s*[^\s,;'"&]+/gi;
const TOKEN_PREFIX_RE =
  /\b(?:hf_[A-Za-z0-9_-]{4,}|ghp_[A-Za-z0-9]{4,}|gho_[A-Za-z0-9]{4,}|github_pat_[A-Za-z0-9_]{4,}|sk-[A-Za-z0-9_-]{4,}|AIza[A-Za-z0-9_-]{8,}|ya29\.[A-Za-z0-9._-]+|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*)/g;

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4([a, b, c]: [number, number, number, number]): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && ((b === 0 && c === 0) || b === 168)) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

function parseIpv6Groups(raw: string): number[] | null {
  const host = raw.toLowerCase();
  if (!host.includes(':')) return null;
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes('.')) {
        const v4 = i === tokens.length - 1 ? parseIpv4(tok) : null;
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };
  const left = parseSide(halves[0] ?? '');
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(halves[1] ?? '');
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  return missing >= 1 ? [...left, ...new Array<number>(missing).fill(0), ...right] : null;
}

function isBlockedIpv6(rawHost: string): boolean {
  if (rawHost.includes('%')) return true;
  const g = parseIpv6Groups(rawHost);
  if (!g) return true;
  if (g.every((v) => v === 0)) return true;
  if (g.slice(0, 7).every((v) => v === 0) && g[7] === 1) return true;
  const first = g[0]!;
  if (first === 0x2002 || first === 0x0064 && g[1] === 0xff9b || first === 0x2001 && g[1] === 0) return true;
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00) return true;
  if (g.slice(0, 5).every((v) => v === 0) && (g[5] === 0xffff || g[5] === 0)) {
    return isBlockedIpv4([(g[6]! >> 8) & 0xff, g[6]! & 0xff, (g[7]! >> 8) & 0xff, g[7]! & 0xff]);
  }
  return false;
}

export function validateWebhookUrl(rawUrl: string): WebhookValidationResult {
  if (typeof rawUrl !== 'string') return { ok: false, error: 'Webhook 地址必须是字符串' };
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, error: 'Webhook 地址不能为空' };
  if (trimmed.length > MAX_URL_LENGTH) return { ok: false, error: 'Webhook 地址长度超出限制' };
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return { ok: false, error: 'Webhook 地址包含非法空白或控制字符' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Webhook 地址格式无效' };
  }
  if (parsed.protocol !== 'https:') return { ok: false, error: 'Webhook 仅允许使用 https:// 协议' };
  if (parsed.username !== '' || parsed.password !== '') return { ok: false, error: 'Webhook 地址禁止内嵌用户名或密码' };
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!host) return { ok: false, error: 'Webhook 缺少有效主机名' };
  if (BLOCKED_HOSTS.has(host) || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, error: 'Webhook 禁止指向回环或本地主机' };
  }
  const ipv4 = parseIpv4(host);
  if (ipv4 && isBlockedIpv4(ipv4)) return { ok: false, error: 'Webhook 禁止指向私网、回环或链路本地 IP' };
  if (host.includes(':') && isBlockedIpv6(host)) return { ok: false, error: 'Webhook 禁止指向私网、回环或无效 IPv6 地址' };
  return { ok: true, normalizedUrl: parsed.toString() };
}

export function redactSensitiveText(text: string, extraSecrets: readonly string[] = []): string {
  let out = typeof text === 'string' ? text : '';
  if (!out) return '';
  const candidates = new Set<string>();
  for (const s of extraSecrets) {
    if (typeof s !== 'string') continue;
    const trimmed = s.trim();
    if (trimmed.length < 3) continue;
    candidates.add(trimmed);
    const enc = encodeURIComponent(trimmed);
    if (enc !== trimmed) candidates.add(enc);
  }
  for (const s of Array.from(candidates).sort((a, b) => b.length - a.length)) {
    out = out.split(s).join('[REDACTED]');
  }
  return out
    .replace(URL_USERINFO_RE, '$1[REDACTED]@')
    .replace(SENSITIVE_QUERY_RE, '$1$2$3[REDACTED]')
    .replace(AUTH_HEADER_RE, '$1: [REDACTED]')
    .replace(AUTH_SCHEME_RE, '$1 [REDACTED]')
    .replace(KV_SECRET_RE, '$1[REDACTED]$2')
    .replace(ENV_SECRET_RE, '$1=[REDACTED]')
    .replace(TOKEN_PREFIX_RE, '[REDACTED]');
}

export function detectWebhookFormat(url: string, configured: WebhookFormat = 'auto'): ConcreteWebhookFormat {
  if (configured !== 'auto') return configured;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === 'open.feishu.cn' || host.endsWith('.feishu.cn') || host.endsWith('.larksuite.com')) return 'feishu';
    if (host === 'oapi.dingtalk.com' || host.endsWith('.dingtalk.com')) return 'dingtalk';
    if (host === 'discord.com' || host.endsWith('.discord.com') || host === 'discordapp.com' || host.endsWith('.discordapp.com')) return 'discord';
  } catch {
    return 'generic';
  }
  return 'generic';
}

function collectUrlSecrets(rawUrl: string, normalizedUrl?: string): string[] {
  const out: string[] = [];
  for (const candidate of [rawUrl, normalizedUrl]) {
    if (!candidate) continue;
    out.push(candidate);
    try {
      const u = new URL(candidate);
      if (u.pathname && u.pathname.length > 1) {
        out.push(`${u.origin}${u.pathname}`, u.pathname);
        if (/\/(?:webhooks|hook|bot)\//i.test(u.pathname)) {
          const tail = u.pathname.split('/').filter(Boolean).at(-1);
          if (tail && tail.length >= 4) out.push(tail);
        }
      }
    } catch {
      // ignore invalid URL during error redaction
    }
  }
  return out;
}

function sanitizeEvent(event: WorkflowNotificationEvent, extraSecrets: readonly string[]): WorkflowNotificationEvent {
  const metadata = event.metadata
    ? Object.fromEntries(
        Object.entries(event.metadata).map(([k, v]) => [
          k,
          SENSITIVE_KEY_RE.test(k) && v != null && v !== ''
            ? '[REDACTED]'
            : typeof v === 'string' ? redactSensitiveText(v, extraSecrets) : v,
        ]),
      )
    : undefined;
  return {
    level: event.level,
    title: redactSensitiveText(event.title, extraSecrets),
    body: redactSensitiveText(event.body, extraSecrets),
    eventType: event.eventType,
    timestamp: event.timestamp ?? Date.now(),
    metadata,
  };
}

export function formatWebhookPayload(format: ConcreteWebhookFormat, event: WorkflowNotificationEvent): Record<string, unknown> {
  const safe = sanitizeEvent(event, []);
  const text = safe.body ? `[Stelaxis] ${safe.title}\n${safe.body}` : `[Stelaxis] ${safe.title}`;
  if (format === 'feishu') return { msg_type: 'text', content: { text } };
  if (format === 'dingtalk') return { msgtype: 'text', text: { content: text } };
  if (format === 'discord') {
    return { content: `**[${safe.level.toUpperCase()}] ${safe.title}**${safe.body ? `\n${safe.body}` : ''}`.slice(0, 1900) };
  }
  return {
    source: 'stelaxis.workflow-automation',
    eventType: safe.eventType ?? 'notification',
    level: safe.level,
    title: safe.title,
    body: safe.body,
    metadata: safe.metadata ?? {},
    timestamp: safe.timestamp,
  };
}

function createFetchTransport(): WebhookTransport {
  return webhookDelivery(url => validateWebhookUrl(url).ok);
}

function truncateSafeError(msg: string, extraSecrets: readonly string[]): string {
  const cleaned = redactSensitiveText(msg, extraSecrets).replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Webhook 推送失败';
  return cleaned.length > MAX_ERROR_LENGTH ? `${cleaned.slice(0, MAX_ERROR_LENGTH)}...` : cleaned;
}

export function createWorkflowNotifier(opts: WorkflowNotifierOptions): WorkflowNotifierPort {
  const transport = opts.transport ?? (opts.allowDefaultFetch ? createFetchTransport() : undefined);

  return {
    validateWebhookUrl,
    redactSensitiveText,
    async notify(event, override) {
      const cfg = opts.getSettings();
      const rawUrl = (override?.webhookUrl ?? cfg.webhookUrl ?? '').trim();
      const secret = override?.webhookSecret ?? cfg.webhookSecret ?? '';
      const formatPref = override?.webhookFormat ?? cfg.webhookFormat ?? 'auto';
      const secrets = secret ? [secret] : [];
      const safeEvent = sanitizeEvent(event, secrets);

      const desktopEnabled = override?.desktopNotify ?? cfg.desktopNotify !== false;
      const webhookEnabled = override?.webhookEnabled ?? (override?.webhookUrl?.trim() ? true : cfg.webhookEnabled !== false);
      let desktopEmitted = false;
      if(desktopEnabled)try {
        opts.emitEvent({ type: 'notification', level: safeEvent.level, title: safeEvent.title, body: safeEvent.body });
        desktopEmitted = true;
      } catch {
        desktopEmitted = false;
      }
      if (!rawUrl || !webhookEnabled) return { desktopEmitted, webhookAttempted: false, webhookOk: false };
      const errSecrets = [...secrets, ...collectUrlSecrets(rawUrl)];
      const checked = validateWebhookUrl(rawUrl);
      if (!checked.ok || !checked.normalizedUrl) {
        return { desktopEmitted, webhookAttempted: false, webhookOk: false, error: truncateSafeError(checked.error ?? 'Webhook 地址无效', errSecrets) };
      }
      const reqErrSecrets = [...secrets, ...collectUrlSecrets(rawUrl, checked.normalizedUrl)];
      const webhookFormat = detectWebhookFormat(checked.normalizedUrl, formatPref);
      if (!transport) {
        return { desktopEmitted, webhookAttempted: false, webhookOk: false, webhookFormat, error: '离线安全模式：未注入 Webhook transport，已跳过外网发送' };
      }
      const body = JSON.stringify(formatWebhookPayload(webhookFormat, safeEvent));
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (secret) {
        const ts = String(safeEvent.timestamp ?? Date.now());
        headers['X-Stelaxis-Timestamp'] = ts;
        headers['X-Stelaxis-Signature-256'] = `sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;
      }
      try {
        const res = await transport({ url: checked.normalizedUrl, method: 'POST', headers, body, timeoutMs: WEBHOOK_TIMEOUT_MS });
        return res.ok
          ? { desktopEmitted, webhookAttempted: true, webhookOk: true, webhookFormat }
          : { desktopEmitted, webhookAttempted: true, webhookOk: false, webhookFormat, error: `Webhook 返回 HTTP ${res.status}` };
      } catch (err) {
        return {
          desktopEmitted,
          webhookAttempted: true,
          webhookOk: false,
          webhookFormat,
          error: truncateSafeError(err instanceof Error ? err.message : 'Webhook 网络请求异常', reqErrSecrets),
        };
      }
    },
  };
}
