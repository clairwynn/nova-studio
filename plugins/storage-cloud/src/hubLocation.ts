import { extractRepoFromUrl, SourceValidationError, validateHttpUrl, validateRepoId,
  validateRevision, validateSafeRelPath } from './urlGuard.js';

type Source = {repoOrUrl: string; revision?: string; filename?: string};

/** One interpretation for access checks, transfers, favorites and cache keys.
 * Never silently widen a malformed file or subdirectory link to a whole repository.
 */
export function hubLocation(input: Source, kind: 'huggingface' | 'modelscope', endpoint?: string) {
  const raw = input.repoOrUrl.trim();
  const ms = kind === 'modelscope';
  const label = ms ? 'ModelScope' : 'HuggingFace';
  let filename = input.filename?.trim() ? validateSafeRelPath(input.filename.trim(), 'filename') : undefined;
  let revision = validateRevision(input.revision);
  if (!/^https?:\/\//i.test(raw)) {
    return {repoOrUrl: validateRepoId(raw.replace(/^\/+|\/+$/g,''), label + ' 仓库'), filename, revision};
  }
  const url = validateHttpUrl(raw, label + ' 地址');
  const hosts = ms ? ['modelscope.cn', 'www.modelscope.cn'] : ['huggingface.co', 'hf-mirror.com', endpoint];
  if (!hosts.includes(url.hostname.toLowerCase()) || (url.port && url.port !== '443')) {
    throw new SourceValidationError(ms ? 'ModelScope 地址域名必须为 modelscope.cn' : 'HuggingFace 地址域名不受信任');
  }
  if(ms&&url.pathname.startsWith('/api/v1/models/')){
    const match=/^\/api\/v1\/models\/([^/]+\/[^/]+)(\/repo)?\/?$/.exec(url.pathname);
    if(!match)throw new SourceValidationError('无法识别 ModelScope 模型接口地址');
    const repoOrUrl=validateRepoId(decodeURIComponent(match[1]!),'ModelScope 仓库');
    const parameters=[...url.searchParams.keys()];
    if(new Set(parameters).size!==parameters.length||parameters.some(key=>key!=='Revision'&&key!=='FilePath'))
      throw new SourceValidationError('ModelScope 文件查询参数无效');
    const linkedRevision=url.searchParams.get('Revision');
    if(linkedRevision){
      const resolved=validateRevision(linkedRevision);
      if(revision!=='main'&&revision!==resolved)throw new SourceValidationError('链接中的版本与填写的版本不一致');
      revision=resolved;
    }
    if(match[2]||url.searchParams.has('FilePath')){
      const linked=validateSafeRelPath(url.searchParams.get('FilePath')??'','filename');
      if(!match[2]||!linked||filename&&filename!==linked)throw new SourceValidationError('ModelScope 文件路径不一致或缺失');
      filename=linked;
    }
    return {repoOrUrl,filename,revision};
  }
  const repoOrUrl = extractRepoFromUrl(url, ms ? 'models' : undefined);
  const path = url.pathname.replace(/^\/|\/$/g, '').split('/');
  if (ms && path[0] === 'models') path.shift();
  const [action, ref, ...parts] = path.slice(2);
  if (path.some(x => !x) || (action && (!ref || !['resolve','blob','tree'].includes(action)))) {
    throw new SourceValidationError('无法识别模型链接，请填写仓库 ID 或完整文件链接');
  }
  if (ref) {
    const resolved = validateRevision(decodeURIComponent(ref));
    if (revision !== 'main' && revision !== resolved) throw new SourceValidationError('链接中的版本与填写的版本不一致');
    revision = resolved;
    if (action === 'tree') {
      if (parts.length) throw new SourceValidationError('暂不支持目录链接，请选择具体文件');
    } else {
      if (!parts.length) throw new SourceValidationError('模型链接缺少文件路径');
      const linked = validateSafeRelPath(parts.map(x => decodeURIComponent(x)).join('/'), 'filename');
      if (filename && filename !== linked) throw new SourceValidationError('链接中的文件路径与填写的路径不一致');
      filename = linked;
    }
  }
  return {repoOrUrl, filename, revision};
}
