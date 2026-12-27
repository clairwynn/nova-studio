import type { FastifyInstance } from 'fastify';
import type { CoreCapabilityRegistry, PluginManager } from '@nova/core';
import type { AutomationQueueItem, ComputeProvider, PluginDiagnosticItem, TrainingEngine } from '@nova/plugin-sdk';

export interface CoreDiscoveryRouteDeps {
  app: FastifyInstance;
  plugins: PluginManager;
  registry: CoreCapabilityRegistry;
  getCompatibility?: () => Readonly<Record<string, unknown>>;
  serverVersion?: string;
}

interface TrainingEngineCapability {
  id: string; displayName: string; description: string;
  supportsModelProfiles: boolean; versionInfo: Awaited<ReturnType<TrainingEngine['getVersionInfo']>>;
}

interface ProviderSummaryConfig<T extends { id: string }, R> {
  providers: readonly T[]; pluginDiags: readonly PluginDiagnosticItem[]; checks: PluginDiagnosticItem[];
  noneCheck: PluginDiagnosticItem; summaryId: string; summaryTitle: string;
  errorLabel: (provider: T) => string; probe: (provider: T) => Promise<R>; formatDetail: (results: readonly R[]) => string;
}

const MAX_ERROR_DETAIL_LENGTH = 240;
const DEFAULT_ERROR_DETAIL = '未知诊断异常';
const GENERIC_ERROR_DETAIL = '诊断检查返回异常';
const STRUCTURED_ERROR_DETAIL = '诊断检查返回结构化异常';
const UNSERIALIZABLE_ERROR_DETAIL = '诊断检查返回不可序列化异常';
const REDACTED = '[REDACTED]';
const SAFE_ERROR_NAMES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'URIError', 'AggregateError', 'AbortError', 'TimeoutError']);

const URL_SCHEME_RE = /([a-z][a-z0-9+.-]{0,15}(?::\/\/|%3a%2f%2f|%253a%252f%252f))/gi;
const URL_AUTH_STOP_RE = /[\s/?#"'<>()（）\[\]{}，。；、]/;
const URL_TRUNC_CRED_RE = /^[^\s/:@?#[\]"'<>()（）{}，。；、]+:(?!\d{1,5}[,;.!?]?$)[^\s/@?#"'\[\]()（）{}，。；、]+$/;
const URL_ENC_PORT_RE = /^(?:[A-Za-z0-9.-]+|%5b[0-9a-f:%.-]+%5d)%(?:25)?3a\d{1,5}[,;.!?]?$/i; const URL_ENC_STOP_RE = /^%(?:25)?(?:2f|3f|23)/i; const URL_ENC_AT_RE = /^%(?:25)?40/i;
const QUOTED_KEY_RE = /(\\?)(["'])([A-Za-z0-9_%-]+)\1\2(\s*:\s*)/g;
const HEADER_KV_KEY_RE = /(?<![A-Za-z0-9_%-])([A-Za-z0-9_%-]+)([^\S\r\n]*:[^\S\r\n]*)/g;
const PARAM_KEY_RE = /(?<![A-Za-z0-9_%-])([A-Za-z0-9_%-]+)([^\S\r\n]*=[^\S\r\n]*)/g;
const ALREADY_REDACTED_RE = /^["']?\[REDACTED\]["']?$/;
const SCALAR_STOP_RE = /[,};\r\n]/;
const PARAM_VALUE_STOP_RE = /[\s&#;"'<>)（）\\\]}，。；、]/;
const BEARER_BASIC_RE = /(?<![A-Za-z0-9_-])(Bearer|Basic)[^\S\r\n]+(?!\[REDACTED\](?:[\s;,)"'\]}（），。；、]|$))(?:(?:\[REDACTED\])+[^\s;,)"'\]}（），。；、]*|[^\s;,)"'\]}（），。；、]+)/gi;
const KNOWN_TOKEN_PREFIX_RE = /(?<![A-Za-z0-9_])(?:hf_[A-Za-z0-9_-]{4,}|ghp_[A-Za-z0-9_-]{4,}|gho_[A-Za-z0-9_-]{4,}|github_pat_[A-Za-z0-9_-]{4,}|sk-[A-Za-z0-9_-]{6,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9._-]{4,}|AKIA[0-9A-Z]{16})/g;
const decodeKey = (raw: string): string => {
  let s = raw;
  for (let i = 0; i < 2 && s.includes('%'); i += 1) {
    const next = s.replace(/%([0-9a-fA-F]{2})/g, (_m, h: string) => { const c = Number.parseInt(h, 16); return c >= 0x20 && c <= 0x7e ? String.fromCharCode(c) : '_'; });
    if (next === s) break; s = next;
  }
  return s.trim();
};
const isSensitiveKey = (raw: string): boolean => {
  const k = decodeKey(raw).replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/(?<=[A-Z])(?=[A-Z][a-z])/g, '_').replace(/[^A-Za-z0-9_-]+/g, '_');
  return /(?:^|[_-])(?:key|sig|sid|sas|token|secret|password|passwd|pwd|api[_-]?key|apikey|private[_-]?key|access[_-]?key|secret[_-]?key|oauth|auth(?:orization)?|cookie|credentials?|signature|session(?:[_-]?id|id)?|bearer|jwt)(?:$|[_-]|[0-9]|s(?:$|[_-]))/i.test(k);
};

function skipQuotedValue(input: string, start: number, quote: string, escaped: boolean): number {
  for (let i = start; i < input.length;) {
    if (input[i] !== '\\') { if (!escaped && input[i] === quote) return i + 1; i += 1; continue; }
    if (!escaped) { i += 2; continue; }
    let n = 1; while (input[i + n] === '\\') n += 1;
    if (input[i + n] === quote && n % 4 === 1) return i + n + 1;
    i += n + (input[i + n] === quote ? 1 : 0);
  }
  return input.length;
}

function redactQuotedAt(s: string, start: number): [string, number] | null {
  const first = s[start];
  const isEsc = first === '\\' && (s[start + 1] === '"' || s[start + 1] === "'");
  if (first !== '"' && first !== "'" && !isEsc) return null;
  const q = isEsc ? s[start + 1]! : first; const esc = isEsc ? '\\' : '';
  return [`${esc}${q}${REDACTED}${esc}${q}`, skipQuotedValue(s, start + esc.length + 1, q, isEsc)];
}

function scanReplace(input: string, re: RegExp, fn: (m: RegExpExecArray, s: string) => [string, number] | null): string {
  let out = ''; let cursor = 0; re.lastIndex = 0;
  for (let m = re.exec(input); m !== null; m = re.exec(input)) {
    const hit = fn(m, input); if (!hit) continue;
    out += input.slice(cursor, m.index + m[0].length) + hit[0];
    cursor = hit[1]; re.lastIndex = hit[1];
  }
  return cursor === 0 ? input : out + input.slice(cursor);
}

function redactUrlCredentials(input: string): string {
  let noAtEnd = -1; return scanReplace(input, URL_SCHEME_RE, (m, s) => {
    const start = m.index + m[0].length; const isLit = m[0].endsWith('://'); let end = start; let at = -1; let atTok = '@'; let encStop = -1;
    for (; end < s.length && !URL_AUTH_STOP_RE.test(s[end]!); end += 1) {
      const tail = !isLit && s[end] === '%' ? s.slice(end, end + 5) : ''; const am = tail && end >= noAtEnd ? URL_ENC_AT_RE.exec(tail) : null;
      if (am) { at = end; atTok = am[0]; end += am[0].length - 1; } else if (s[end] === '@' && (isLit || end >= noAtEnd)) { at = end; atTok = '@'; }
      else if (tail && encStop === -1 && URL_ENC_STOP_RE.test(tail)) { encStop = end; if (at === -1 && end < noAtEnd) break; }
    }
    if (end === start) return null; if (!isLit && at === -1 && end > noAtEnd) noAtEnd = end; if (at > start) return [`${REDACTED}${atTok}`, at + atTok.length];
    const authEnd = !isLit && encStop !== -1 ? encStop : end; const auth = s.slice(start, authEnd);
    return URL_TRUNC_CRED_RE.test(auth) || (/%(?:25)?(?:40|3a)/i.test(auth) && (isLit || !URL_ENC_PORT_RE.test(auth))) ? [`${REDACTED}${isLit ? '@' : /%25/i.test(m[0]) ? '%2540' : '%40'}`, authEnd] : null;
  });
}

function sanitizeDiagnosticText(raw: string): string {
  const normalized = raw.replace(/(?:[\u0000-\u0008\u000e-\u001f\u007f]|[^\S\r\n])+/g, ' ').replace(/[\r\n]+/g, '\n').replace(/ ?\n ?/g, '\n').trim();
  if (!normalized) return '';
  let redacted = redactUrlCredentials(normalized);
  redacted = scanReplace(redacted, QUOTED_KEY_RE, (m, s) => {
    if (!isSensitiveKey(m[3]!)) return null;
    const start = m.index + m[0].length; const quoted = redactQuotedAt(s, start);
    if (quoted) return quoted;
    if (!s[start] || s[start] === '{' || s[start] === '[') return null;
    let end = start; while (end < s.length && !SCALAR_STOP_RE.test(s[end]!)) end += 1;
    return end === start || ALREADY_REDACTED_RE.test(s.slice(start, end).trim()) ? null : [REDACTED, end];
  });
  redacted = scanReplace(redacted, HEADER_KV_KEY_RE, (m, s) => {
    if (!isSensitiveKey(m[1]!)) return null;
    const start = m.index + m[0].length; const nl = s.indexOf('\n', start); const end = nl === -1 ? s.length : nl;
    const trimmed = s.slice(start, end).trim();
    return !trimmed || ALREADY_REDACTED_RE.test(trimmed) ? null : [REDACTED, end];
  });
  redacted = redacted.replace(BEARER_BASIC_RE, '$1 [REDACTED]').replace(KNOWN_TOKEN_PREFIX_RE, REDACTED);
  redacted = scanReplace(redacted, PARAM_KEY_RE, (m, s) => {
    if (!isSensitiveKey(m[1]!)) return null;
    const start = m.index + m[0].length; const quoted = redactQuotedAt(s, start);
    if (quoted) return quoted;
    let end = start; while (s.startsWith(REDACTED, end)) end += REDACTED.length;
    if (end === start + REDACTED.length && (!s[end] || PARAM_VALUE_STOP_RE.test(s[end]!))) return null;
    while (end < s.length && !PARAM_VALUE_STOP_RE.test(s[end]!)) end += 1;
    return end === start ? null : [REDACTED, end];
  });
  const collapsed = redacted.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  return collapsed.length > MAX_ERROR_DETAIL_LENGTH ? `${collapsed.slice(0, MAX_ERROR_DETAIL_LENGTH - 3)}...` : collapsed;
}

const sanitizeDiagnosticField = (value: unknown): string =>
  typeof value === 'string' ? sanitizeDiagnosticText(value) : value === undefined || value === null ? '' : formatErrorDetail(value);
const safeCall = <T>(fn: () => T, fallback: T): T => { try { return fn(); } catch { return fallback; } };
const readStringProp = (target: object, key: string, ownOnly = false): string | null => safeCall(() => {
  if (ownOnly && !Object.prototype.hasOwnProperty.call(target, key)) return null;
  const val = (target as Record<string, unknown>)[key]; return typeof val === 'string' ? val : null;
}, null);

/** Safely converts an unknown thrown value into a bounded, redacted diagnostic summary without serializing object fields. */
export function formatErrorDetail(reason: unknown): string {
  if (reason === null || reason === undefined) return DEFAULT_ERROR_DETAIL;
  if (typeof reason === 'string') return sanitizeDiagnosticText(reason) || DEFAULT_ERROR_DETAIL;
  if (typeof reason === 'symbol') return sanitizeDiagnosticText(Symbol.prototype.toString.call(reason)) || DEFAULT_ERROR_DETAIL;
  if (typeof reason === 'bigint' || typeof reason === 'number' || typeof reason === 'boolean') return sanitizeDiagnosticText(String(reason));
  if (typeof reason === 'function') return '[function]';
  if (safeCall(() => reason instanceof Error, false)) {
    const cleaned = sanitizeDiagnosticText(readStringProp(reason, 'message') ?? '');
    if (cleaned) return cleaned;
    const name = readStringProp(reason, 'name');
    return name !== null && SAFE_ERROR_NAMES.has(name) ? name : GENERIC_ERROR_DETAIL;
  }
  if (!safeCall(() => Array.isArray(reason), false)) {
    const cleaned = sanitizeDiagnosticText(readStringProp(reason, 'message', true) ?? '');
    if (cleaned) return cleaned;
  }
  return safeCall(() => Object.getPrototypeOf(reason) === null, true) ? UNSERIALIZABLE_ERROR_DETAIL : STRUCTURED_ERROR_DETAIL;
}

function safeList<T>(fn: () => readonly T[], checks: PluginDiagnosticItem[], errId: string, errLabel: string): readonly T[] {
  try { const items = fn(); return Array.isArray(items) ? items : []; }
  catch (reason) {
    checks.push({ id: errId, label: errLabel, ok: false, severity: 'warning', detail: formatErrorDetail(reason) });
    return [];
  }
}

const countListItems = (lists: readonly (readonly unknown[])[]): number =>
  lists.reduce((sum, items) => sum + (Array.isArray(items) ? items.length : 0), 0);
function formatQueueSummary(lists: readonly (readonly AutomationQueueItem[])[]): string {
  let total = 0; let running = 0; let queued = 0;
  for (const items of lists) {
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      total += 1;
      if (item.status === 'running') running += 1;
      else if (item.status === 'queued') queued += 1;
    }
  }
  return `已就绪，队列共 ${total} 项（运行中 ${running} / 排队中 ${queued}）`;
}

async function collectComputeDiagnostics(computeProviders: readonly ComputeProvider[], checks: PluginDiagnosticItem[]): Promise<void> {
  if (computeProviders.length === 0) {
    checks.push({ id: 'compute:none', label: '云端算力插件（可选）', ok: true, severity: 'info', detail: '当前未启用任何算力插件，可在插件中心按需安装或启用' });
    return;
  }
  const settled = await Promise.allSettled(
    computeProviders.map(async (cp): Promise<PluginDiagnosticItem[]> => {
      if (!cp.checkHealth) return [{ id: `${cp.id}:ready`, label: cp.displayName || cp.id, ok: true, severity: 'ok', detail: '已注册（未声明自定义健康探测）' }];
      const res = await cp.checkHealth();
      if (!res || !Array.isArray(res.checks)) return [{ id: `${cp.id}:error`, label: cp.displayName || cp.id, ok: false, severity: 'warning', detail: '健康探测返回格式异常' }];
      return res.checks.map((c, idx) => ({
        id: `${cp.id}:${typeof c?.id === 'string' && c.id ? c.id : `check-${idx}`}`,
        label: (typeof c?.label === 'string' ? sanitizeDiagnosticText(c.label) : '') || (cp.displayName || cp.id),
        ok: Boolean(c?.ok),
        severity: c?.ok ? 'ok' : 'warning',
        detail: sanitizeDiagnosticField(c?.detail),
      }));
    }),
  );
  settled.forEach((res, idx) => {
    const cp = computeProviders[idx]!;
    if (res.status === 'fulfilled') checks.push(...res.value);
    else checks.push({ id: `${cp.id}:error`, label: safeCall(() => cp.displayName || cp.id, cp.id), ok: false, severity: 'warning', detail: formatErrorDetail(res.reason) });
  });
}

async function collectRegistryDiagnostics(registry: CoreCapabilityRegistry, checks: PluginDiagnosticItem[]): Promise<PluginDiagnosticItem[]> {
  try {
    const collected = await registry.collectDiagnostics();
    return Array.isArray(collected)
      ? collected.filter((d): d is PluginDiagnosticItem => Boolean(d) && typeof d === 'object').map((d) => ({ ...d, detail: sanitizeDiagnosticField(d.detail) }))
      : [];
  } catch (reason) {
    checks.push({ id: 'plugins:diagnostics:error', label: '插件诊断收集异常', ok: false, severity: 'warning', detail: formatErrorDetail(reason) });
    return [];
  }
}

async function appendProviderSummary<T extends { id: string }, R>(cfg: ProviderSummaryConfig<T, R>): Promise<void> {
  if (cfg.providers.length === 0) { cfg.checks.push(cfg.noneCheck); return; }
  const uncovered = cfg.providers.filter((p) => !cfg.pluginDiags.some((d) => typeof d.id === 'string' && d.id.startsWith(`${p.id}:`)));
  if (uncovered.length === 0) return;
  const settled = await Promise.allSettled(uncovered.map(async (p) => cfg.probe(p)));
  const results: R[] = [];
  settled.forEach((res, idx) => {
    const provider = uncovered[idx]!;
    if (res.status === 'fulfilled') { results.push(res.value); return; }
    let label = provider.id;
    try { label = cfg.errorLabel(provider) || provider.id; } catch { label = provider.id; }
    cfg.checks.push({ id: `${provider.id}:error`, label, ok: false, severity: 'warning', detail: formatErrorDetail(res.reason) });
  });
  if (results.length === 0) return;
  const countText = results.length === uncovered.length ? `${uncovered.length}` : `${results.length}/${uncovered.length}`;
  try {
    cfg.checks.push({ id: cfg.summaryId, label: `${cfg.summaryTitle} (${countText})`, ok: true, severity: 'ok', detail: sanitizeDiagnosticField(cfg.formatDetail(results)) });
  } catch (reason) {
    cfg.checks.push({ id: `${cfg.summaryId}:error`, label: cfg.summaryTitle, ok: false, severity: 'warning', detail: formatErrorDetail(reason) });
  }
}

/** Registers core read-only discovery endpoints: /plugins, /capabilities, /diagnostics. */
export function registerCoreDiscoveryRoutes({ app, plugins, registry, getCompatibility, serverVersion }: CoreDiscoveryRouteDeps): void {
  app.get('/api/core/plugins', async () => ({ plugins: plugins.listPlugins(), groups: plugins.listPluginGroups(), navigation: plugins.listSidebarNavigation(), compatibility: getCompatibility?.() }));

  app.get('/api/core/capabilities', async () => {
    const engines = registry.listTrainingEngines();
    const settled = await Promise.allSettled(engines.map(async (e): Promise<TrainingEngineCapability> => ({
      id: e.id, displayName: e.displayName, description: e.description,
      supportsModelProfiles: typeof e.listModelProfiles === 'function', versionInfo: await e.getVersionInfo(),
    })));
    const trainingEngines = settled.filter((r): r is PromiseFulfilledResult<TrainingEngineCapability> => r.status === 'fulfilled').map((r) => r.value);
    const datasetProviders = registry.listDatasetProviders();
    const storageProviders = registry.listStorageProviders();
    const workflowPorts = registry.listWorkflowPorts();
    return {
      computeProviders: registry.listComputeProviders().map((p) => ({
        id: p.id, displayName: p.displayName, supportsStorageMount: Boolean(p.mountStorage), supportsDirTransfer: Boolean(p.packAndUploadDir && p.downloadAndExtractDir),
      })),
      trainingEngines,
      datasetProviders: datasetProviders.map((d) => ({ id: d.id })),
      storageProviders: storageProviders.map((s) => ({ id: s.id, displayName: s.displayName })),
      workflowPorts: workflowPorts.map((w) => ({ id: w.id })),
      hasDatasetProvider: datasetProviders.length > 0, hasStorageProvider: storageProviders.length > 0, hasWorkflowPort: workflowPorts.length > 0,
    };
  });

  app.get('/api/core/diagnostics', async () => {
    const checks: PluginDiagnosticItem[] = [];
    const list = safeList(() => plugins.listPlugins(), checks, 'plugins:list:error', '插件列表读取异常');
    const activeCount = list.filter((p) => p.status === 'active').length;
    checks.unshift({ id: 'core', label: 'Nova Studio 微内核服务', ok: true, severity: 'ok', detail: `${serverVersion ? 'v' + serverVersion + ' · ' : ''}${activeCount} / ${list.length} 个插件活跃` });

    await collectComputeDiagnostics(safeList(() => registry.listComputeProviders(), checks, 'compute:list:error', '算力提供器列表异常'), checks);
    const pluginDiags = await collectRegistryDiagnostics(registry, checks);
    checks.push(...pluginDiags);

    await appendProviderSummary({
      providers: safeList(() => registry.listDatasetProviders(), checks, 'datasets:list:error', '数据集提供器列表异常'), pluginDiags, checks,
      noneCheck: { id: 'datasets:none', label: '数据集插件（可选）', ok: true, severity: 'info', detail: '当前未启用数据集提供器插件' },
      summaryId: 'datasets:summary', summaryTitle: '数据集提供器', errorLabel: (dp) => `数据集提供器 (${dp.id})`,
      probe: (dp) => dp.listDatasets(), formatDetail: (lists) => `已就绪，共发现 ${countListItems(lists)} 个数据集`,
    });
    await appendProviderSummary({
      providers: safeList(() => registry.listStorageProviders(), checks, 'storage:list:error', '云端存储与模型源列表异常'), pluginDiags, checks,
      noneCheck: { id: 'storage:none', label: '云端存储与模型源插件（可选）', ok: true, severity: 'info', detail: '当前未启用云端存储与模型源插件' },
      summaryId: 'storage:summary', summaryTitle: '云端存储与模型源', errorLabel: (sp) => sp.displayName,
      probe: (sp) => sp.listCachedModels(), formatDetail: (lists) => `已就绪，共缓存 ${countListItems(lists)} 个模型资产`,
    });
    await appendProviderSummary({
      providers: safeList(() => registry.listWorkflowPorts(), checks, 'automation:list:error', '自动化与工作流列表异常'), pluginDiags, checks,
      noneCheck: { id: 'automation:none', label: '自动化与工作流插件（可选）', ok: true, severity: 'info', detail: '当前未启用自动化与工作流插件' },
      summaryId: 'automation:summary', summaryTitle: '自动化与工作流', errorLabel: (wp) => `自动化与工作流 (${wp.id})`,
      probe: (wp) => wp.listQueue(), formatDetail: formatQueueSummary,
    });
    return { ok: checks.every((c) => c.ok), checks };
  });
}
