import {buildSourceAuthHeaders} from './sourceAuth.js';
export {buildSourceAuthHeaders} from './sourceAuth.js';
import {hubLocation} from './hubLocation.js';
import { pinnedFetch } from './publicProbe.js';
import { probeSource } from './sourceProbe.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ModelAssetSource } from '@stelaxis/plugin-sdk';
import {
  HF_MIRROR_ENDPOINT,
  type CheckAccessResponse,
  type ResolvedSourcePlan,
  type SourceCheckOptions,
  type SourceCredentials,
  type SourceResolveOptions,
} from './types.js';
import {
  SourceValidationError,
  isSafeFileSegment,
  resolveHfEndpoint,
  sanitizeSecretText,
  validateHttpUrl,
  validateRevision,
  validateSafeRelPath,
} from './urlGuard.js';

export {
  SourceValidationError,
  resolveHfEndpoint,
  sanitizeSecretText,
  validateHttpUrl,
  validateSafeRelPath,
  validateSafeToken,
} from './urlGuard.js';

const CIVITAI_ID_RE = /^(?:civitai:)?(\d{1,12})$/i;

const encodePathSegments = (rel: string): string =>
  rel.split('/').map(encodeURIComponent).join('/');

const joinTargetRel = (subdir: string, leaf: string): string =>
  subdir ? `${subdir}/${leaf}` : leaf;

export function resolveModelAssetSource(
  asset: ModelAssetSource,
  opts: SourceResolveOptions = {},
): ResolvedSourcePlan {
  if (asset.sourceType === 'local_path') {
    throw new SourceValidationError('Phase 11 云端直下不支持 local_path 来源，请改用云端源站或直链');
  }

  const subdir = validateSafeRelPath(asset.targetSubdir ?? '', 'targetSubdir');
  const hf = asset.sourceType === 'huggingface';
  const hfEndpoint = hf && asset.requiresAuth === true ? 'https://huggingface.co' :
    hf ? resolveHfEndpoint(opts.hfEndpoint, opts.preferMirror) : '';
  const location = asset.sourceType === 'huggingface' || asset.sourceType === 'modelscope'
    ? hubLocation(asset, asset.sourceType, hf ? new URL(hfEndpoint).hostname : undefined)
    : {filename: asset.filename ? validateSafeRelPath(asset.filename, 'filename') : undefined,
      revision: validateRevision(asset.revision), repoOrUrl: asset.repoOrUrl};
  const {filename, revision, repoOrUrl: repoId} = location;
  const normAsset: ModelAssetSource = { ...asset, ...location, targetSubdir: subdir };

  if (asset.sourceType === 'huggingface') {
    const isRepo = !filename;
    const filePath = !isRepo ? filename! : undefined;
    const probeUrl = filePath
      ? `${hfEndpoint}/${repoId}/resolve/${encodeURIComponent(revision)}/${encodePathSegments(filePath)}`
      : `${hfEndpoint}/api/models/${repoId}${revision === 'main' ? '' : `/revision/${encodeURIComponent(revision)}`}`;
    const tag = hfEndpoint === HF_MIRROR_ENDPOINT ? 'HF-Mirror' : 'HuggingFace';
    return {
      asset: normAsset,
      sourceType: 'huggingface',
      downloadMode: isRepo ? 'repo' : 'file',
      authKind: 'hf',
      hfEndpoint,
      hfRepoId: repoId,
      sourceLabel: `${tag}:${repoId}${filePath ? `/${filePath}` : ''}`,
      probeUrl,
      ...(filePath ? { downloadUrl: probeUrl } : {}),
      targetRelPath: joinTargetRel(subdir, filePath ?? repoId.replace('/', '__')),
    };
  }

  if (asset.sourceType === 'modelscope') {
    const isRepo = !filename;
    const filePath = !isRepo ? filename! : undefined;
    const probeUrl = filePath
      ? `https://modelscope.cn/api/v1/models/${repoId}/repo?Revision=${encodeURIComponent(revision)}&FilePath=${encodeURIComponent(filePath)}`
      : `https://modelscope.cn/api/v1/models/${repoId}${revision === 'main' ? '' : `?Revision=${encodeURIComponent(revision)}`}`;
    return {
      asset: normAsset,
      sourceType: 'modelscope',
      downloadMode: isRepo ? 'repo' : 'file',
      authKind: 'modelscope',
      msRepoId: repoId,
      sourceLabel: `ModelScope:${repoId}${filePath ? `/${filePath}` : ''}`,
      probeUrl,
      ...(filePath ? { downloadUrl: probeUrl } : {}),
      targetRelPath: joinTargetRel(subdir, filePath ?? repoId.replace('/', '__')),
    };
  }

  if (asset.sourceType === 'civitai') {
    const raw = asset.repoOrUrl.trim();
    if (!raw) throw new SourceValidationError('Civitai 模型源不能为空');
    const idMatch = CIVITAI_ID_RE.exec(raw);
    let downloadUrl: string;
    let versionId: string | undefined;
    let hasQuery = false;
    if (idMatch) {
      versionId = idMatch[1]!;
      downloadUrl = `https://civitai.com/api/download/models/${versionId}`;
    } else {
      const url = validateHttpUrl(raw, 'Civitai 地址');
      const host = url.hostname.toLowerCase();
      if (url.protocol !== 'https:' || (host !== 'civitai.com' && !host.endsWith('.civitai.com'))) {
        throw new SourceValidationError('Civitai 地址必须为 https://civitai.com 域名');
      }
      const hasSecretParam = Array.from(url.searchParams.keys()).some((k) =>
        /^(?:token|api_?key|access_token|secret)$/i.test(k),
      );
      if (hasSecretParam) {
        throw new SourceValidationError('禁止在 Civitai URL 查询参数中明文携带 token 或密钥');
      }
      downloadUrl = url.toString();
      versionId = /\/models\/(\d+)/.exec(url.pathname)?.[1];
      hasQuery = Boolean(url.search);
    }
    const urlHash = createHash('sha256').update(downloadUrl).digest('hex');
    const defaultLeaf = versionId
      ? (hasQuery ? `civitai-${versionId}-${urlHash.slice(0, 8)}.safetensors` : `civitai-${versionId}.safetensors`)
      : `civitai-${urlHash.slice(0, 12)}.safetensors`;
    return {
      asset: normAsset,
      sourceType: 'civitai',
      downloadMode: 'file',
      authKind: 'civitai',
      civitaiModelVersionId: versionId,
      sourceLabel: `Civitai:${versionId ?? 'custom'}`,
      probeUrl: downloadUrl,
      downloadUrl,
      targetRelPath: joinTargetRel(subdir, filename ?? defaultLeaf),
    };
  }

  if (asset.sourceType === 'direct_url') {
    const url = validateHttpUrl(asset.repoOrUrl, '直链 URL');
    const rawLeaf = url.pathname.endsWith('/')?'':path.posix.basename(url.pathname);
    const safeLeaf = isSafeFileSegment(rawLeaf)?rawLeaf:asset.role+'-'+createHash('sha256').update(url.href).digest('hex').slice(0,12)+'.bin';
    return {
      asset: normAsset,
      sourceType: 'direct_url',
      downloadMode: 'file',
      authKind: 'none',
      sourceLabel: `DirectURL:${url.hostname}`,
      probeUrl: url.toString(),
      downloadUrl: url.toString(),
      targetRelPath: joinTargetRel(subdir, filename ?? safeLeaf),
    };
  }

  throw new SourceValidationError(`不支持的模型源类型：${String(asset.sourceType)}`);
}

export async function checkSourceAccess(opts: SourceCheckOptions): Promise<CheckAccessResponse> {
  const secrets = [opts.token];
  if (opts.requiresAuth === false) opts = { ...opts, token: undefined };
  let plan: ResolvedSourcePlan;
  try {
    plan = resolveModelAssetSource(
      {
        role: opts.role ?? 'transformer',
        sourceType: opts.sourceType,
        repoOrUrl: opts.repoOrUrl,
        revision: opts.revision ?? 'main',
        filename: opts.filename,
        targetSubdir: '',
        requiresAuth: opts.requiresAuth ?? Boolean(opts.token),
      },
      opts.sourceType === 'huggingface' && opts.token?.trim()
        ? { hfEndpoint: 'https://huggingface.co', preferMirror: false }
        : { hfEndpoint: opts.hfEndpoint, preferMirror: opts.preferMirror },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, detail: sanitizeSecretText(msg, secrets) };
  }

  const safeEndpoint = sanitizeSecretText(plan.probeUrl, secrets);
  if (opts.requiresAuth && (!opts.token?.trim() || plan.authKind === 'none')) {
    return { ok: false, statusCode: 401, detail: '该模型源缺少可用的鉴权凭据' };
  }
  let headers: Record<string, string>;
  try {
    const creds: SourceCredentials =
      plan.authKind === 'hf'
        ? { hfToken: opts.token }
        : plan.authKind === 'modelscope'
          ? { modelscopeToken: opts.token }
          : plan.authKind === 'civitai'
            ? { civitaiToken: opts.token }
            : {};
    headers = buildSourceAuthHeaders(plan, creds);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, endpoint: safeEndpoint, detail: sanitizeSecretText(msg, secrets) };
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  if (opts.signal?.aborted) abort();
  else opts.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, opts.timeoutMs ?? 10_000);
  try {
    const result=await probeSource(plan.probeUrl,headers,opts.fetchImpl??pinnedFetch,controller.signal,
      opts.followRedirects!==false,secrets);
    const requested=plan.asset.revision,observed=result.metadata?.repoCommit;
    if(result.ok&&plan.authKind==='hf'&&/^[a-f0-9]{40}$/i.test(requested)&&observed&&requested.toLowerCase()!==observed)
      return {ok:false,statusCode:409,endpoint:safeEndpoint,detail:'源站未返回所选 Hugging Face 提交'};
    return {...result,endpoint:safeEndpoint};
  } catch (error) {
    const text=sanitizeSecretText(error instanceof Error?error.message:String(error),secrets);
    return {ok:false,endpoint:safeEndpoint,detail:controller.signal.aborted?'源站探测已取消或超时':'源站探测失败：'+text};
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort',abort);
  }
}
