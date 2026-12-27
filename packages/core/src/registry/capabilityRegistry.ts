import type {
  CapabilityRegistry,
  ComputeProvider,
  DatasetProvider,
  Disposable,
  PluginDiagnosticItem,
  StorageCloudProvider,
  TrainingEngine,
  TrainingWorkloadPort,
  WorkflowAutomationPort,
} from '@nova/plugin-sdk';
import { RunCapabilityOwnership, type RunCapabilityKind, type RunCapabilityReference } from './runCapabilityOwnership.js';

type DiagnosticCallback = () => Promise<PluginDiagnosticItem[]> | PluginDiagnosticItem[];
type DiagnosticSeverity = NonNullable<PluginDiagnosticItem['severity']>;

const MAX_DETAIL_LEN = 240;
const REDACTED = '[REDACTED]';
const DEFAULT_DIAG_ERROR = '未知诊断异常';
const STRUCTURED_DIAG_ERROR = '诊断回调返回结构化异常';
const UNSTRINGIFIABLE_DIAG_ERROR = '诊断回调返回不可字符串化异常';
const SAFE_ERROR_NAMES = new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'URIError', 'EvalError', 'AggregateError', 'AbortError', 'TimeoutError',
]);
const VALID_SEVERITIES: ReadonlySet<DiagnosticSeverity> = new Set(['ok', 'info', 'warning', 'error']);

const SENSITIVE_KEY_TEST_RE = /(?:^|[_-])(?:key|sig|sid|sas|token|secret|password|passwd|pwd|api[_-]?key|apikey|private[_-]?key|access[_-]?key|secret[_-]?key|oauth|auth(?:orization)?|cookie|credentials?|signature|session(?:[_-]?id|id)?|bearer|jwt)(?:$|[_-]|[0-9]|s(?:$|[_-]))/i;
const URL_SCHEME_RE = /([a-z][a-z0-9+.-]{0,15}(?::\/\/|%3a%2f%2f|%253a%252f%252f))/gi;
const URL_AUTH_STOP_RE = /[\s/?#"'<>()（）[\]{}，。；、]/;
const URL_TRUNC_CRED_RE = /^[^\s/:@?#[\]"'<>()（）{}，。；、]+:(?!\d{1,5}[,;.!?]?$)[^\s/@?#"'<>[\]()（）{}，。；、]+$/;
const URL_ENC_PORT_RE = /^(?:[A-Za-z0-9.-]+|%5b[0-9a-f:%.-]+%5d)%(?:25)?3a\d{1,5}[,;.!?]?$/i;
const URL_ENC_STOP_RE = /^%(?:25)?(?:2f|3f|23)/i;
const URL_ENC_AT_RE = /^%(?:25)?40/i;
const QUOTED_KEY_RE = /(\\?)(["'])([A-Za-z0-9_%-]+)\1\2(\s*:\s*)/g;
const HEADER_KV_KEY_RE = /(?<![A-Za-z0-9_%-])([A-Za-z0-9_%-]+)([^\S\r\n]*:[^\S\r\n]*)/g;
const PARAM_KEY_RE = /(?<![A-Za-z0-9_%-])([A-Za-z0-9_%-]+)([^\S\r\n]*=[^\S\r\n]*)/g;
const ALREADY_REDACTED_RE = /^["']?\[REDACTED\]["']?$/;
const SCALAR_STOP_RE = /[,};\r\n]/;
const PARAM_VALUE_STOP_RE = /[\s&#;"'<>)（）\\\]}，。；、]/;
const BEARER_BASIC_RE = /(?<![A-Za-z0-9_-])(Bearer|Basic)[^\S\r\n]+(?!\[REDACTED\](?:[\s;,)"'\]}（），。；、]|$))(?:(?:\[REDACTED\])+[^\s;,)"'\]}（），。；、]*|[^\s;,)"'\]}（），。；、]+)/gi;
const KNOWN_TOKEN_PREFIX_RE = /(?<![A-Za-z0-9_])(?:hf_[A-Za-z0-9_-]{4,}|ghp_[A-Za-z0-9_-]{4,}|gho_[A-Za-z0-9_-]{4,}|github_pat_[A-Za-z0-9_-]{4,}|sk-[A-Za-z0-9_-]{6,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9._-]{4,}|AKIA[0-9A-Z]{16})/g;

function decodePercentKey(key: string): string {
  let s = key;
  for (let i = 0; i < 2 && s.includes('%'); i += 1) {
    const next = s.replace(/%([0-9a-fA-F]{2})/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : '_';
    });
    if (next === s) break;
    s = next;
  }
  return s.trim();
}

function isSensitiveKey(key: string): boolean {
  const normalized = decodePercentKey(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/(?<=[A-Z])(?=[A-Z][a-z])/g, '_').replace(/[^A-Za-z0-9_-]+/g, '_');
  return SENSITIVE_KEY_TEST_RE.test(normalized);
}

function skipQuotedValue(input: string, start: number, quote: string, escaped: boolean): number {
  for (let i = start; i < input.length;) {
    if (input[i] !== '\\') {
      if (!escaped && input[i] === quote) return i + 1;
      i += 1;
      continue;
    }
    if (!escaped) {
      i += 2;
      continue;
    }
    let n = 1;
    while (input[i + n] === '\\') n += 1;
    if (input[i + n] === quote && n % 4 === 1) return i + n + 1;
    i += n + (input[i + n] === quote ? 1 : 0);
  }
  return input.length;
}

function redactQuotedAt(s: string, start: number): [string, number] | null {
  const first = s[start];
  const isEsc = first === '\\' && (s[start + 1] === '"' || s[start + 1] === "'");
  if (first !== '"' && first !== "'" && !isEsc) return null;
  const q = isEsc ? s[start + 1]! : first;
  const esc = isEsc ? '\\' : '';
  return [`${esc}${q}${REDACTED}${esc}${q}`, skipQuotedValue(s, start + esc.length + 1, q, isEsc)];
}

function scanReplace(input: string, re: RegExp, fn: (m: RegExpExecArray, s: string) => [string, number] | null): string {
  let out = '';
  let cursor = 0;
  re.lastIndex = 0;
  for (let m = re.exec(input); m !== null; m = re.exec(input)) {
    const hit = fn(m, input);
    if (!hit) continue;
    out += input.slice(cursor, m.index + m[0].length) + hit[0];
    cursor = hit[1];
    re.lastIndex = hit[1];
  }
  return cursor === 0 ? input : out + input.slice(cursor);
}

function redactUrlCredentials(input: string): string {
  let noAtEnd = -1;
  return scanReplace(input, URL_SCHEME_RE, (m, s) => {
    const scheme = m[0];
    const start = m.index + scheme.length;
    const isLit = scheme.endsWith('://');
    let end = start;
    let at = -1;
    let atTok = '@';
    let encStop = -1;
    for (; end < s.length && !URL_AUTH_STOP_RE.test(s[end]!); end += 1) {
      const tail = !isLit && s[end] === '%' ? s.slice(end, end + 5) : '';
      const am = tail && end >= noAtEnd ? URL_ENC_AT_RE.exec(tail) : null;
      if (am) {
        at = end;
        atTok = am[0];
        end += am[0].length - 1;
      } else if (s[end] === '@' && (isLit || end >= noAtEnd)) {
        at = end;
        atTok = '@';
      } else if (tail && encStop === -1 && URL_ENC_STOP_RE.test(tail)) {
        encStop = end;
        if (at === -1 && end < noAtEnd) break;
      }
    }
    if (end === start) return null;
    if (!isLit && at === -1 && end > noAtEnd) noAtEnd = end;
    if (at > start) return [`${REDACTED}${atTok}`, at + atTok.length];
    const authEnd = !isLit && encStop !== -1 ? encStop : end;
    const auth = s.slice(start, authEnd);
    const encCred = /%(?:25)?(?:40|3a)/i.test(auth) && (isLit || !URL_ENC_PORT_RE.test(auth));
    if (!URL_TRUNC_CRED_RE.test(auth) && !encCred) return null;
    return [`${REDACTED}${isLit ? '@' : /%25/i.test(scheme) ? '%2540' : '%40'}`, authEnd];
  });
}

function redactParamValues(input: string): string {
  return scanReplace(input, PARAM_KEY_RE, (m, s) => {
    if (!isSensitiveKey(m[1]!)) return null;
    const start = m.index + m[0].length;
    const quoted = redactQuotedAt(s, start);
    if (quoted) return quoted;
    let end = start;
    while (s.startsWith(REDACTED, end)) end += REDACTED.length;
    if (end === start + REDACTED.length && (!s[end] || PARAM_VALUE_STOP_RE.test(s[end]!))) return null;
    while (end < s.length && !PARAM_VALUE_STOP_RE.test(s[end]!)) end += 1;
    return end === start ? null : [REDACTED, end];
  });
}

function sanitizeDiagnosticText(raw: string): string {
  const normalized = raw
    .replace(/(?:[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]|[^\S\r\n])+/g, ' ')
    .replace(/[\r\n]+/g, '\n').replace(/\n | \n/g, '\n').trim();
  if (!normalized) return '';
  let redacted = redactUrlCredentials(normalized);
  redacted = scanReplace(redacted, QUOTED_KEY_RE, (m, s) => {
    if (!isSensitiveKey(m[3]!)) return null;
    const start = m.index + m[0].length;
    const quoted = redactQuotedAt(s, start);
    if (quoted) return quoted;
    if (!s[start] || s[start] === '{' || s[start] === '[') return null;
    let end = start;
    while (end < s.length && !SCALAR_STOP_RE.test(s[end]!)) end += 1;
    return end === start || ALREADY_REDACTED_RE.test(s.slice(start, end).trim()) ? null : [REDACTED, end];
  });
  redacted = scanReplace(redacted, HEADER_KV_KEY_RE, (m, s) => {
    if (!isSensitiveKey(m[1]!)) return null;
    const start = m.index + m[0].length;
    const nl = s.indexOf('\n', start);
    const end = nl === -1 ? s.length : nl;
    const trimmed = s.slice(start, end).trim();
    return !trimmed || ALREADY_REDACTED_RE.test(trimmed) ? null : [REDACTED, end];
  });
  redacted = redacted.replace(BEARER_BASIC_RE, `$1 ${REDACTED}`).replace(KNOWN_TOKEN_PREFIX_RE, REDACTED);
  redacted = redactParamValues(redacted);
  const collapsed = redacted.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  return collapsed.length > MAX_DETAIL_LEN ? `${collapsed.slice(0, MAX_DETAIL_LEN - 3)}...` : collapsed;
}

function formatDiagnosticError(err: unknown): string {
  try {
    if (err === null || err === undefined) return DEFAULT_DIAG_ERROR;
    if (typeof err === 'string') return sanitizeDiagnosticText(err) || DEFAULT_DIAG_ERROR;
    if (err instanceof Error) {
      const rawMessage: unknown = err.message;
      if (typeof rawMessage === 'string') {
        const cleaned = sanitizeDiagnosticText(rawMessage);
        if (cleaned) return cleaned;
      }
      const rawName: unknown = err.name;
      return typeof rawName === 'string' && SAFE_ERROR_NAMES.has(rawName) ? rawName : '诊断回调返回异常';
    }
    if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint') {
      return sanitizeDiagnosticText(String(err)) || DEFAULT_DIAG_ERROR;
    }
    if (typeof err === 'object') {
      return Object.getPrototypeOf(err) === null ? UNSTRINGIFIABLE_DIAG_ERROR : STRUCTURED_DIAG_ERROR;
    }
    return UNSTRINGIFIABLE_DIAG_ERROR;
  } catch {
    return UNSTRINGIFIABLE_DIAG_ERROR;
  }
}

function createDiagnosticErrorItem(pluginId: string, detail: string): PluginDiagnosticItem {
  return { id: `${pluginId}:diagnostic-error`, label: `插件诊断异常 (${pluginId})`, ok: false, severity: 'warning', detail };
}

function isDiagnosticSeverity(value: unknown): value is DiagnosticSeverity {
  return typeof value === 'string' && VALID_SEVERITIES.has(value as DiagnosticSeverity);
}

function normalizeDiagnosticItems(pluginId: string, raw: unknown): PluginDiagnosticItem[] {
  if (!Array.isArray(raw)) return [createDiagnosticErrorItem(pluginId, '诊断回调返回非数组结果')];
  const items: PluginDiagnosticItem[] = [];
  for (let idx = 0; idx < raw.length; idx += 1) {
    const entry: unknown = raw[idx];
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const cleanId = typeof rec.id === 'string'
      ? redactParamValues(redactUrlCredentials(rec.id.replace(/[\u0000-\u001f\u007f]+/g, ' ')))
        .replace(KNOWN_TOKEN_PREFIX_RE, REDACTED)
        .trim()
      : '';
    const baseId = cleanId.length > 0 ? cleanId.slice(0, MAX_DETAIL_LEN) : `item-${idx}`;
    const ok = Boolean(rec.ok);
    const label = typeof rec.label === 'string' ? sanitizeDiagnosticText(rec.label) || pluginId : pluginId;
    const severity: DiagnosticSeverity = isDiagnosticSeverity(rec.severity) ? rec.severity : ok ? 'ok' : 'warning';
    const rawDetail = rec.detail;
    const detail = typeof rawDetail === 'string'
      ? sanitizeDiagnosticText(rawDetail)
      : rawDetail === null || rawDetail === undefined ? '' : formatDiagnosticError(rawDetail);
    items.push({ id: baseId.startsWith(`${pluginId}:`) ? baseId : `${pluginId}:${baseId}`, label, ok, severity, detail });
  }
  return raw.length > 0 && items.length === 0 ? [createDiagnosticErrorItem(pluginId, '诊断回调返回畸形条目')] : items;
}

async function runDiagnosticCallback(pluginId: string, fn: DiagnosticCallback): Promise<PluginDiagnosticItem[]> {
  try {
    return normalizeDiagnosticItems(pluginId, await fn());
  } catch (err) {
    return [createDiagnosticErrorItem(pluginId, formatDiagnosticError(err))];
  }
}

export class CoreCapabilityRegistry implements CapabilityRegistry {
  private readonly computeProviders = new Map<string, ComputeProvider>();
  private readonly trainingEngines = new Map<string, TrainingEngine>();
  private readonly datasetProviders = new Map<string, DatasetProvider>();
  private readonly storageProviders = new Map<string, StorageCloudProvider>();
  private readonly workflowPorts = new Map<string, WorkflowAutomationPort>();
  private readonly trainingWorkloads = new Map<string, TrainingWorkloadPort>();
  private readonly diagnostics = new Map<string, Set<DiagnosticCallback>>();
  private readonly runOwners = new RunCapabilityOwnership();

  private registerUnique<T extends { id: string }>(
    map: Map<string, T>, item: T, label: string, owner?: { pluginId: string; kind: RunCapabilityKind },
  ): Disposable {
    const id = item.id;
    if (map.has(id)) {
      throw new Error(`${label} ID「${id}」已被其他活跃插件占用`);
    }
    map.set(id, item);
    const releaseOwner = owner && this.runOwners.claim(owner.kind, id, owner.pluginId);
    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (map.get(id) === item) {
          map.delete(id);
          releaseOwner?.();
        }
      },
    };
  }

  referencesForRunDependency(pluginId: string): RunCapabilityReference[] {
    return this.runOwners.references(pluginId);
  }

  private getOrFirst<T>(map: Map<string, T>, id?: string): T | null {
    if (id) return map.get(id) ?? null;
    const first = map.values().next();
    return first.done ? null : first.value;
  }

  registerComputeProvider(provider: ComputeProvider, pluginId?: string): Disposable {
    return this.registerUnique(this.computeProviders, provider, '算力提供器', pluginId ? { pluginId, kind: 'compute' } : undefined);
  }
  getComputeProvider(id?: string): ComputeProvider | null { return this.getOrFirst(this.computeProviders, id); }
  listComputeProviders(): ComputeProvider[] { return Array.from(this.computeProviders.values()); }

  registerTrainingEngine(engine: TrainingEngine, pluginId?: string): Disposable {
    return this.registerUnique(this.trainingEngines, engine, '训练器引擎', pluginId ? { pluginId, kind: 'engine' } : undefined);
  }
  getTrainingEngine(id: string): TrainingEngine | null { return this.trainingEngines.get(id) ?? null; }
  listTrainingEngines(): TrainingEngine[] { return Array.from(this.trainingEngines.values()); }

  registerDatasetProvider(provider: DatasetProvider, pluginId?: string): Disposable {
    return this.registerUnique(this.datasetProviders, provider, '数据集提供器', pluginId ? { pluginId, kind: 'dataset' } : undefined);
  }
  getDatasetProvider(id?: string): DatasetProvider | null { return this.getOrFirst(this.datasetProviders, id); }
  listDatasetProviders(): DatasetProvider[] { return Array.from(this.datasetProviders.values()); }

  registerStorageProvider(provider: StorageCloudProvider, pluginId?: string): Disposable {
    return this.registerUnique(this.storageProviders, provider, '存储提供器', pluginId ? { pluginId, kind: 'storage' } : undefined);
  }
  getStorageProvider(id?: string): StorageCloudProvider | null { return this.getOrFirst(this.storageProviders, id); }
  listStorageProviders(): StorageCloudProvider[] { return Array.from(this.storageProviders.values()); }

  registerWorkflowPort(port: WorkflowAutomationPort): Disposable {
    return this.registerUnique(this.workflowPorts, port, '工作流端口');
  }
  getWorkflowPort(id?: string): WorkflowAutomationPort | null { return this.getOrFirst(this.workflowPorts, id); }
  listWorkflowPorts(): WorkflowAutomationPort[] { return Array.from(this.workflowPorts.values()); }

  registerTrainingWorkload(port: TrainingWorkloadPort): Disposable {
    return this.registerUnique(this.trainingWorkloads, port, '训练工作负载');
  }
  getTrainingWorkload(id?: string): TrainingWorkloadPort | null { return this.getOrFirst(this.trainingWorkloads, id); }
  listTrainingWorkloads(): TrainingWorkloadPort[] { return Array.from(this.trainingWorkloads.values()); }

  registerDiagnostic(pluginId: string, fn: DiagnosticCallback): Disposable {
    let bucket = this.diagnostics.get(pluginId);
    if (!bucket) {
      bucket = new Set();
      this.diagnostics.set(pluginId, bucket);
    }
    bucket.add(fn);
    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        bucket.delete(fn);
        if (this.diagnostics.get(pluginId) === bucket && bucket.size === 0) {
          this.diagnostics.delete(pluginId);
        }
      },
    };
  }

  async collectDiagnostics(): Promise<PluginDiagnosticItem[]> {
    const entries: Array<{ pluginId: string; fn: DiagnosticCallback }> = [];
    for (const [pluginId, bucket] of this.diagnostics.entries()) {
      for (const fn of bucket) {
        entries.push({ pluginId, fn });
      }
    }
    const settled = await Promise.allSettled(
      entries.map(({ pluginId, fn }) => runDiagnosticCallback(pluginId, fn)),
    );
    const results: PluginDiagnosticItem[] = [];
    for (let i = 0; i < settled.length; i += 1) {
      const outcome = settled[i];
      const entry = entries[i];
      if (!outcome || !entry) continue;
      if (outcome.status === 'fulfilled') {
        results.push(...outcome.value);
      } else {
        results.push(createDiagnosticErrorItem(entry.pluginId, formatDiagnosticError(outcome.reason)));
      }
    }
    return results;
  }
}
