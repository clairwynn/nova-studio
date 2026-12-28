import type {
  ModelAssetSource, ModelProfile, PluginContext,
  SourceAccessCheckOptions, SourceAccessCheckResult, StorageCloudProvider,
} from '@stelaxis/plugin-sdk';
import type { PreflightActionHint, TrainerPreflightCheckItem } from './preflightTypes.js';

export const DEFAULT_SOURCE_CHECK_TIMEOUT_MS = 8_000;

export interface TokenAccessPreflightOptions {
  profile: Pick<ModelProfile, 'assets'> & { id?: string; name?: string };
  selectedAsset?: ModelAssetSource;
  storageProvider?: StorageCloudProvider | null;
  ctx?: Pick<PluginContext, 'registry' | 'settings'>;
  hfToken?: string;
  civitaiToken?: string;
  modelscopeToken?: string;
  preferMirror?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface ProbeOutcome { result?: SourceAccessCheckResult; error?: unknown; timedOut: boolean; aborted: boolean; }
interface AssetEval { status: 'ok' | 'warning' | 'error'; code: string; detail: string; action?: PreflightActionHint; }
interface LocalTokens { hfToken: string; civitaiToken: string; modelscopeToken: string; }

const KNOWN_TOKEN_RE =
  /(?<![A-Za-z0-9_])(?:hf_[A-Za-z0-9_-]{4,}|civitai_[A-Za-z0-9_-]{4,}|ms_[A-Za-z0-9_-]{4,}|ghp_[A-Za-z0-9_-]{4,}|github_pat_[A-Za-z0-9_-]{4,}|sk-[A-Za-z0-9_-]{6,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9._-]{4,}|AKIA[0-9A-Z]{16})/g;
const BEARER_HEADER_RE = /\b(Bearer|Basic)\s+[^\s,;'"`<>]+/gi;
const AUTH_KV_RE = /(\bAuthorization['"]?\s*[:=]\s*['"]?)(?:(?:Bearer|Basic)\s+)?[^\s,;'"`<>}\]]+/gi;
const QUERY_SECRET_RE =
  /([?&](?:token|api_?key|access_token|secret|auth|key|sig|signature|policy|key-pair-id|awsaccesskeyid|googleaccessid|x-(?:amz|goog)-(?:signature|credential|security-token))=)[^&\s#'"]+/gi;
const ASSIGN_SECRET_RE =
  /(\b(?:hf_?token|civitai_?token|modelscope_?token|api_?key|access_?token)['"]?\s*[:=]\s*['"]?)[^\s,;'"`}\]]+/gi;
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi;
const URL_STRIP_RE = /https?:\/\/\S+/gi;
const AUTH_ERROR_RE =
  /\b(?:401|403|unauthorized|forbidden|gated|access\s+denied|permission\s+denied|auth(?:entication|orization)?\s+failed|invalid\s+token|missing\s+(?:token|credentials?|auth)|token\s+(?:required|missing|invalid|expired)|bad\s+credentials)\b|未授权|鉴权失败|认证失败|权限不足|无权限|无权访问|访问受限|模型受限|受限模型|缺少凭据|缺少\s*token|未配置\s*token|未填写\s*token|需要[^，。]*token|无效[^，。]*token|凭据(?:无效|缺失|错误)/i;
const NETWORK_TIMEOUT_RE =
  /\b(?:timeout|timed?\s*out|aborted|aborterror|timeouterror|etimedout|econnrefused|econnreset|enotfound|enetunreach|ehostunreach|eai_again|esockettimedout|fetch\s+failed|network\s*(?:error|unreachable)?|socket\s+hang\s+up|dns|offline|und_err|408|429|50[0234])\b|超时|不可达|无法连接|网络|探测失败|连接失败|断网|离线|无法预判|已取消|中断/i;
const TIMEOUT_ERR_CODE_RE = /^(?:ETIMEDOUT|ESOCKETTIMEDOUT)$/i;
const NET_ERR_CODE_RE = /^(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN)$/i;
const HTTP_AUTH_STATUS_RE = /\b(401|403)\b/;

export function redactSecretText(text: string, secrets: readonly (string | undefined)[] = []): string {
  const unique = Array.from(new Set(secrets.map((s) => s?.trim() ?? '').filter((s) => s.length >= 4)))
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const token of unique) {
    out = out.split(token).join('[REDACTED]');
    const enc = encodeURIComponent(token);
    if (enc !== token && enc.length >= 4) out = out.split(enc).join('[REDACTED]');
  }
  return out
    .replace(AUTH_KV_RE, '$1[REDACTED]')
    .replace(BEARER_HEADER_RE, '$1 [REDACTED]')
    .replace(QUERY_SECRET_RE, '$1[REDACTED]')
    .replace(ASSIGN_SECRET_RE, '$1[REDACTED]')
    .replace(URL_USERINFO_RE, '$1[REDACTED]@')
    .replace(KNOWN_TOKEN_RE, '[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
}

const normalizeTimeoutMs = (raw?: number): number =>
  typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? Math.max(1, Math.min(Math.round(raw), 60_000))
    : DEFAULT_SOURCE_CHECK_TIMEOUT_MS;

const clampText = (text: string, max = 96): string => (text.length > max ? `${text.slice(0, max - 3)}...` : text);

const assetLabel = (a: ModelAssetSource, secrets: readonly (string | undefined)[]): string =>
  clampText(redactSecretText(a.filename ? `${a.repoOrUrl}/${a.filename}` : a.repoOrUrl, secrets)) || a.role;

const buildAuthAction = (sourceType: ModelAssetSource['sourceType']): PreflightActionHint =>
  sourceType === 'civitai'
    ? { kind: 'open_settings_civitai', label: '去填写 Civitai Token', route: '/settings' }
    : { kind: 'open_settings_hf', label: '去填写 HF_TOKEN', route: '/settings' };

const tokenName = (sourceType: ModelAssetSource['sourceType']): string =>
  sourceType === 'civitai' ? 'Civitai Token' : sourceType === 'modelscope' ? 'ModelScope Token' : 'HF_TOKEN';

const pickLocalToken = (sourceType: ModelAssetSource['sourceType'], tokens: LocalTokens): string =>
  sourceType === 'huggingface' ? tokens.hfToken : sourceType === 'civitai' ? tokens.civitaiToken : sourceType === 'modelscope' ? tokens.modelscopeToken : '';

function makeCheck(
  severity: TrainerPreflightCheckItem['severity'], code: string, detail: string,
  metrics: Record<string, number | string | boolean>, action?: PreflightActionHint,
): TrainerPreflightCheckItem {
  return {
    id: 'token', phase: 'pre_acquire', label: '源站权限',
    ok: severity !== 'error', severity, code, detail, metrics, ...(action ? { action } : {}),
  };
}

function readErrorMeta(err: unknown): { name: string; code: string; statusCode?: number; message: string } {
  if (!err || typeof err !== 'object') return { name: '', code: '', message: String(err ?? '') };
  const rec = err as { name?: unknown; code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown };
  const st = typeof rec.statusCode === 'number' ? rec.statusCode : typeof rec.status === 'number' ? rec.status : undefined;
  return {
    name: typeof rec.name === 'string' ? rec.name : '',
    code: typeof rec.code === 'string' ? rec.code : '',
    statusCode: st !== undefined && Number.isInteger(st) ? st : undefined,
    message: typeof rec.message === 'string' ? rec.message : String(err),
  };
}

async function invokeCheckWithTimeout(
  storageProvider: StorageCloudProvider, checkOpts: SourceAccessCheckOptions, timeoutMs: number, externalSignal?: AbortSignal,
): Promise<ProbeOutcome> {
  if (externalSignal?.aborted) return { timedOut: false, aborted: true };
  const inner = new AbortController();
  let timedOut = false;
  let aborted = false;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  return new Promise<ProbeOutcome>((resolve) => {
    const finish = (outcome: ProbeOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
      externalSignal?.removeEventListener('abort', onExternalAbort);
      resolve(outcome);
    };
    const onExternalAbort = (): void => { aborted = true; inner.abort(); finish({ timedOut: false, aborted: true }); };
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    timer = setTimeout(() => { timedOut = true; inner.abort(); finish({ timedOut: true, aborted: false }); }, timeoutMs);
    const payload: SourceAccessCheckOptions = { ...checkOpts, timeoutMs, signal: inner.signal };
    Promise.resolve()
      .then(() => storageProvider.checkSourceAccess(payload))
      .then((result) => finish({ result, timedOut, aborted }), (error: unknown) => finish({ error, timedOut, aborted }));
  });
}

function classifyFailure(
  asset: ModelAssetSource, label: string, outcome: ProbeOutcome, timeoutMs: number, secrets: readonly (string | undefined)[], selected = false,
): AssetEval {
  if (outcome.timedOut) return { status: 'warning', code: 'TOKEN_CHECK_TIMEOUT', detail: `源站权限探测超时（>${timeoutMs}ms），暂无法预判受限底模 ${label} 权限` };
  if (outcome.aborted) return { status: 'warning', code: 'TOKEN_CHECK_ABORTED', detail: `源站权限探测已中断，暂无法预判受限底模 ${label} 权限` };

  const errMeta = outcome.error !== undefined ? readErrorMeta(outcome.error) : null;
  const resCode = outcome.result?.statusCode;
  const statusCode = typeof resCode === 'number' && Number.isInteger(resCode) ? resCode : errMeta?.statusCode;
  const rawDetail = outcome.result ? String(outcome.result.detail ?? '') : (errMeta?.message ?? '');
  const cleanDetail = clampText(redactSecretText(selected ? rawDetail.replace(URL_STRIP_RE, '') : rawDetail, secrets).split('\n')[0]?.trim() ?? '');
  const stripped = cleanDetail.replace(URL_STRIP_RE, '');

  if (selected && statusCode === 404) {
    return { status: 'error', code: 'MODEL_SOURCE_NOT_FOUND', detail: '收藏模型的仓库、版本或文件已不存在，请重新选择模型源' };
  }
  if (statusCode === 401 || statusCode === 403 || AUTH_ERROR_RE.test(stripped)) {
    const codeTag = statusCode === 401 || statusCode === 403 ? String(statusCode) : HTTP_AUTH_STATUS_RE.exec(stripped)?.[1];
    const reason = codeTag ? `HTTP ${codeTag}` : cleanDetail || '未授权或缺少有效凭据';
    return {
      status: 'error', code: 'TOKEN_ACCESS_DENIED', action: buildAuthAction(asset.sourceType),
      detail: `受限底模 ${label} 鉴权失败（${reason}），请前往系统设置填写有效 ${tokenName(asset.sourceType)}`,
    };
  }
  const isTimeout = errMeta?.name === 'AbortError' || errMeta?.name === 'TimeoutError'
    || TIMEOUT_ERR_CODE_RE.test(errMeta?.code ?? '') || /\b(?:timeout|timed?\s*out|aborted)\b|超时/i.test(stripped);
  if (isTimeout) return { status: 'warning', code: 'TOKEN_CHECK_TIMEOUT', detail: `源站权限探测超时，暂无法预判受限底模 ${label} 权限` };
  const isNet = NETWORK_TIMEOUT_RE.test(stripped) || NET_ERR_CODE_RE.test(errMeta?.code ?? '');
  return {
    status: 'warning', code: isNet ? 'TOKEN_CHECK_UNREACHABLE' : 'TOKEN_CHECK_INDETERMINATE',
    detail: cleanDetail ? `源站暂不可达，无法预判受限底模 ${label} 权限（${cleanDetail}）` : `源站暂不可达，无法预判受限底模 ${label} 权限`,
  };
}

function dedupeAuthAssets(assets: readonly ModelAssetSource[]): ModelAssetSource[] {
  const seen = new Set<string>();
  const out: ModelAssetSource[] = [];
  for (const a of assets) {
    if (a.requiresAuth !== true || a.sourceType === 'local_path') continue;
    const key = `${a.sourceType}|${a.repoOrUrl}|${a.revision ?? ''}|${a.filename ?? ''}`;
    if (!seen.has(key)) { seen.add(key); out.push(a); }
  }
  return out;
}

export async function checkTokenAccessPreflight(opts: TokenAccessPreflightOptions): Promise<TrainerPreflightCheckItem> {
  const selected = opts.selectedAsset;
  const authAssets = dedupeAuthAssets((opts.profile.assets ?? []).filter((asset) => asset !== selected));
  if (selected) authAssets.unshift(selected);
  if (authAssets.length === 0) {
    return makeCheck('ok', 'TOKEN_NOT_REQUIRED', '当前底模均为公开资产，无需源站 Token 鉴权', { requiredAuthCount: 0, checkedCount: 0 });
  }

  const storageProvider = opts.storageProvider !== undefined ? opts.storageProvider : (opts.ctx?.registry.getStorageProvider() ?? null);
  const hfToken = (opts.hfToken ?? opts.ctx?.settings.getCore<string>('hfToken', '') ?? '').trim();
  const civitaiToken = (opts.civitaiToken ?? opts.ctx?.settings.getCore<string>('civitaiToken', '') ?? '').trim();
  const modelscopeToken = (opts.modelscopeToken ?? '').trim();
  const tokens: LocalTokens = { hfToken, civitaiToken, modelscopeToken };
  const secrets = [opts.hfToken, opts.civitaiToken, opts.modelscopeToken, hfToken, civitaiToken, modelscopeToken];
  const timeoutMs = normalizeTimeoutMs(opts.timeoutMs);

  if (!storageProvider) {
    if (selected) return makeCheck('error', 'MODEL_SOURCE_UNAVAILABLE', '收藏模型所需的存储插件已停用，请重新选择模型源', {});
    for (const asset of authAssets) {
      if (asset.sourceType === 'direct_url' || pickLocalToken(asset.sourceType, tokens)) continue;
      const label = assetLabel(asset, secrets);
      return makeCheck(
        'error', 'TOKEN_MISSING',
        redactSecretText(`受限底模 ${label} 缺少 ${tokenName(asset.sourceType)}，请先前往系统设置填写后再启动`, secrets),
        { requiredAuthCount: authAssets.length, checkedCount: 0, storageProviderAvailable: false },
        buildAuthAction(asset.sourceType),
      );
    }
    return makeCheck('warning', 'STORAGE_PROVIDER_UNAVAILABLE', '未启用云端存储插件，已检测到受限底模凭据但跳过在线权限探测',
      { requiredAuthCount: authAssets.length, checkedCount: 0, storageProviderAvailable: false });
  }

  const evaluations = await Promise.all(authAssets.map(async (asset): Promise<AssetEval> => {
    const isSelected = asset === selected;
    const label = isSelected ? '收藏模型' : assetLabel(asset, secrets);
    const token = pickLocalToken(asset.sourceType, tokens);
    const checkOpts: SourceAccessCheckOptions = {
      sourceType: asset.sourceType, repoOrUrl: asset.repoOrUrl,
      ...(token ? { token } : {}), ...(asset.revision ? { revision: asset.revision } : {}),
      ...(asset.filename ? { filename: asset.filename } : {}),
      ...(opts.preferMirror !== undefined ? { preferMirror: opts.preferMirror } : {}),
      ...(isSelected ? { role: asset.role, requiresAuth: asset.requiresAuth } : {}),
    };
    const outcome = await invokeCheckWithTimeout(storageProvider, checkOpts, timeoutMs, opts.signal);
    if (outcome.result && typeof outcome.result === 'object' && outcome.result.ok === true) {
      return { status: 'ok', code: 'TOKEN_ACCESS_OK', detail: `${label}源站校验通过` };
    }
    return classifyFailure(asset, label, outcome, timeoutMs, secrets, isSelected);
  }));

  const firstErr = evaluations.find((e) => e.status === 'error');
  if (firstErr) {
    const failedCount = evaluations.filter((e) => e.status === 'error').length;
    return makeCheck('error', firstErr.code, redactSecretText(firstErr.detail, secrets),
      { requiredAuthCount: authAssets.length, checkedCount: evaluations.length, failedCount, timeoutMs }, firstErr.action);
  }
  const firstWarn = evaluations.find((e) => e.status === 'warning');
  if (firstWarn) {
    const warningCount = evaluations.filter((e) => e.status === 'warning').length;
    return makeCheck('warning', firstWarn.code, redactSecretText(firstWarn.detail, secrets),
      { requiredAuthCount: authAssets.length, checkedCount: evaluations.length, warningCount, timeoutMs });
  }
  return makeCheck('ok', 'TOKEN_ACCESS_OK', `${selected ? '收藏模型及附带资产' : '受限底模'}源站校验通过（共 ${evaluations.length} 项）`,
    { requiredAuthCount: authAssets.length, checkedCount: evaluations.length, timeoutMs });
}
