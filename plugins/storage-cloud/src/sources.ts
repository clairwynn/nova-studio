import path from 'node:path';
import type { ModelAssetSource } from '@stelaxis/plugin-sdk';
import {
  HF_MIRROR_ENDPOINT,
  type CheckAccessResponse,
  type FetchLike,
  type ResolvedSourcePlan,
  type SourceCheckOptions,
  type SourceCredentials,
  type SourceResolveOptions,
} from './types.js';
import {
  SourceValidationError,
  extractRepoFromUrl,
  isSafeFileSegment,
  resolveHfEndpoint,
  sanitizeSecretText,
  validateHttpUrl,
  validateRedirectLocation,
  validateRepoId,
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
  const filename = asset.filename ? validateSafeRelPath(asset.filename, 'filename') : undefined;
  const revision = validateRevision(asset.revision);
  const normAsset: ModelAssetSource = { ...asset, revision, filename, targetSubdir: subdir };

  if (asset.sourceType === 'huggingface') {
    const hfEndpoint = resolveHfEndpoint(opts.hfEndpoint, opts.preferMirror);
    const epHost = new URL(hfEndpoint).hostname.toLowerCase();
    let repoId: string;
    if (/^https?:\/\//i.test(asset.repoOrUrl.trim())) {
      const url = validateHttpUrl(asset.repoOrUrl, 'HuggingFace 地址');
      const host = url.hostname.toLowerCase();
      if (host !== 'huggingface.co' && host !== 'hf-mirror.com' && host !== epHost) {
        throw new SourceValidationError('HuggingFace 地址域名不受信任');
      }
      repoId = extractRepoFromUrl(url);
    } else {
      repoId = validateRepoId(asset.repoOrUrl, 'HuggingFace 仓库');
    }
    const isRepo = !filename;
    const filePath = !isRepo ? filename! : undefined;
    const probeUrl = filePath
      ? `${hfEndpoint}/${repoId}/resolve/${encodePathSegments(revision)}/${encodePathSegments(filePath)}`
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
    let repoId: string;
    if (/^https?:\/\//i.test(asset.repoOrUrl.trim())) {
      const url = validateHttpUrl(asset.repoOrUrl, 'ModelScope 地址');
      const host = url.hostname.toLowerCase();
      if (host !== 'modelscope.cn' && host !== 'www.modelscope.cn') {
        throw new SourceValidationError('ModelScope 地址域名必须为 modelscope.cn');
      }
      repoId = extractRepoFromUrl(url, 'models');
    } else {
      repoId = validateRepoId(asset.repoOrUrl, 'ModelScope 仓库');
    }
    const isRepo = !filename;
    const filePath = !isRepo ? filename! : undefined;
    const probeUrl = filePath
      ? `https://modelscope.cn/models/${repoId}/resolve/${encodePathSegments(revision)}/${encodePathSegments(filePath)}`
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
    }
    return {
      asset: normAsset,
      sourceType: 'civitai',
      downloadMode: 'file',
      authKind: 'civitai',
      civitaiModelVersionId: versionId,
      sourceLabel: `Civitai:${versionId ?? 'custom'}`,
      probeUrl: downloadUrl,
      downloadUrl,
      targetRelPath: joinTargetRel(subdir, filename ?? `civitai-${versionId ?? asset.role}.safetensors`),
    };
  }

  if (asset.sourceType === 'direct_url') {
    const url = validateHttpUrl(asset.repoOrUrl, '直链 URL');
    const rawLeaf = path.posix.basename(url.pathname) || `${asset.role}.bin`;
    const safeLeaf = isSafeFileSegment(rawLeaf) ? rawLeaf : `${asset.role}.bin`;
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

export function buildSourceAuthHeaders(
  plan: Pick<ResolvedSourcePlan, 'authKind'>,
  creds: SourceCredentials = {},
): Record<string, string> {
  const tokenMap: Record<ResolvedSourcePlan['authKind'], string | undefined> = {
    hf: creds.hfToken,
    modelscope: creds.modelscopeToken,
    civitai: creds.civitaiToken,
    none: undefined,
  };
  const tok = tokenMap[plan.authKind]?.trim() ?? '';
  if (!tok) return {};
  if (/[\r\n\0]/.test(tok)) {
    throw new SourceValidationError('鉴权 Token 包含非法控制字符');
  }
  return { Authorization: `Bearer ${tok}` };
}

export async function checkSourceAccess(opts: SourceCheckOptions): Promise<CheckAccessResponse> {
  const secrets = [opts.token];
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
      { hfEndpoint: opts.hfEndpoint, preferMirror: opts.preferMirror },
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

  const fetchFn: FetchLike = opts.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (opts.signal?.aborted) abort();
  else opts.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 10_000);
  const followRedirects = opts.followRedirects === true;
  const maxRedirects = 5;
  try {
    let currentUrl = new URL(plan.probeUrl);
    let currentHeaders: Record<string, string> = { ...headers };
    const visited = new Set<string>([currentUrl.toString()]);

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const res = await fetchFn(currentUrl.toString(), {
        method: 'HEAD',
        headers: currentHeaders,
        redirect: 'manual',
        signal: controller.signal,
      });
      if (res.status >= 200 && res.status < 300) {
        return { ok: true, statusCode: res.status, endpoint: safeEndpoint, detail: `源站可访问（HTTP ${res.status}）` };
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers?.get?.('location')?.trim();
        if (!loc) {
          return { ok: true, statusCode: res.status, endpoint: safeEndpoint, detail: `源站可访问（HTTP ${res.status} 重定向）` };
        }
        let nextUrl: URL;
        try {
          nextUrl = validateRedirectLocation(loc, currentUrl);
        } catch {
          return { ok: false, statusCode: res.status, endpoint: safeEndpoint, detail: '重定向目标命中安全拦截策略' };
        }
        if (!followRedirects) {
          return { ok: true, statusCode: res.status, endpoint: safeEndpoint, detail: `源站可访问（HTTP ${res.status} 重定向）` };
        }
        const nextStr = nextUrl.toString();
        if (visited.has(nextStr)) {
          return { ok: false, statusCode: res.status, endpoint: safeEndpoint, detail: '重定向目标存在循环跳转，已拦截' };
        }
        if (hop === maxRedirects) {
          return { ok: false, statusCode: res.status, endpoint: safeEndpoint, detail: '重定向次数超过安全上限，已拦截' };
        }
        if (nextUrl.origin !== currentUrl.origin) {
          currentHeaders = {};
        }
        visited.add(nextStr);
        currentUrl = nextUrl;
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, statusCode: res.status, endpoint: safeEndpoint, detail: `源站鉴权失败或模型受限（HTTP ${res.status}）` };
      }
      if (res.status === 404) {
        return { ok: false, statusCode: res.status, endpoint: safeEndpoint, detail: '目标仓库或文件不存在（HTTP 404）' };
      }
      return { ok: false, statusCode: res.status, endpoint: safeEndpoint, detail: `源站返回异常状态（HTTP ${res.status}）` };
    }
    return { ok: false, endpoint: safeEndpoint, detail: '重定向次数超过安全上限，已拦截' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, endpoint: safeEndpoint, detail: `源站探测失败：${sanitizeSecretText(msg, secrets)}` };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', abort);
  }
}
