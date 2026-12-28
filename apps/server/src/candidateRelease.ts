const endpoint = 'https://api.github.com/repos/clairwynn/nova-studio/releases/latest';
const publicReleases = 'https://github.com/clairwynn/nova-studio/releases/';
const versionTag = /^v?((?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7}))$/;
const record = (value: unknown): Record<string,unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string,unknown> : {};

export function readPublicRelease(raw: unknown, current: string) {
  const data = record(raw);
  const tag = typeof data.tag_name === 'string' ? data.tag_name : '';
  const version = versionTag.exec(tag)?.[1];
  if (data.draft !== false || data.prerelease !== false || !version || !Array.isArray(data.assets)) {
    throw new Error('发布信息不可用');
  }
  const base = current.split('.').map(Number);
  const change = version.split('.').map((n,i) => Number(n) - (base[i] ?? 0)).find(n => n !== 0);
  const candidates = data.assets.map(record).filter(item =>
    item.state === 'uploaded' && typeof item.name === 'string' &&
    /^stelaxis[_-]v?([0-9.]+)[_-]x64[-_]setup\.exe$/i.exec(item.name)?.[1] === version &&
    typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size > 0);
  const file = candidates.length === 1 ? candidates[0] : undefined;
  const sha256 = typeof file?.digest === 'string' ? /^sha256:([a-f0-9]{64})$/i.exec(file.digest)?.[1] : undefined;
  return {
    version, newer: (change ?? 0) > 0, url: publicReleases + 'tag/' + tag,
    installer: file ? { name: String(file.name), size: Number(file.size), sha256:sha256?.toLowerCase() ?? null } : null,
  };
}

export async function fetchPublicRelease(current: string, request: typeof fetch = fetch) {
  const response = await request(endpoint, {
    method: 'GET', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(12_000),
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Stelaxis/' + current },
  });
  if (response.status === 404) { await response.body?.cancel(); return null; }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('暂时无法读取发布页');
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += chunk.value.length;
      if (received > 1024 * 1024) throw new Error('发布信息过大');
      parts.push(chunk.value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return readPublicRelease(JSON.parse(Buffer.concat(parts).toString('utf8')),current);
}
