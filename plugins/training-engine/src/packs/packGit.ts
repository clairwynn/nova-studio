import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import { z } from 'zod';
import { safeSource } from '../config/fields.js';
import { MAX_PACK_BYTES, PackError, rejectSize, verifiedGitUrl, verifyGitRef } from './packSecurity.js';

export interface GitArchiveAdapter {
  readArchive(url: string, ref?: string): Promise<{ archive: Buffer; revision: string }>;
  latestRef(url: string, ref?: string): Promise<string | null>;
}

const trustedHosts = new Set(['api.github.com', 'codeload.github.com', 'gitlab.com']);
const hash = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i);
export const revisionSchema = hash.transform((value) => value.toLowerCase());

export function gitFailure(): PackError {
  return new PackError('PACK_GIT_READ_FAILED', '未能读取指定公开仓库的版本或归档', 502);
}

type Reader = (url: URL, maximum: number) => Promise<Buffer>;

/** This transport does not inherit Git credentials, checkout hooks, proxies, or redirect targets. */
async function readPublic(url: URL, maximum: number): Promise<Buffer> {
  if (url.protocol !== 'https:' || !trustedHosts.has(url.hostname) || url.port || url.username || url.password) throw gitFailure();
  const addresses = await lookup(url.hostname, { all: true });
  const selected = addresses[0];
  if (!selected || addresses.some(({ address, family }) => !safeSource('https://' + (family === 6 ? '[' + address + ']' : address)))) {
    throw gitFailure();
  }
  return new Promise<Buffer>((resolve, reject) => {
    const request = get(url, {
      agent: false, signal: AbortSignal.timeout(30_000), family: selected.family,
      lookup: (_host, _options, done) => done(null, selected.address, selected.family),
      headers: { 'user-agent': 'Stelaxis/3.0', 'accept-encoding': 'identity' },
    }, (response) => {
      if (response.statusCode !== 200 || Number(response.headers['content-length']) > maximum) {
        response.destroy();
        reject(gitFailure());
        return;
      }
      let total = 0;
      const chunks: Buffer[] = [];
      response.on('error', () => reject(gitFailure()));
      response.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maximum) {
          response.destroy();
          reject(new PackError('PACK_SIZE_LIMIT', '仓库返回的数据超出允许大小', 413));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => response.complete ? resolve(Buffer.concat(chunks, total)) : reject(gitFailure()));
    });
    request.on('error', () => reject(gitFailure()));
  });
}

function gitLocation(url: string, ref = 'HEAD') {
  const parsed = new URL(verifiedGitUrl(url));
  if (!verifyGitRef(ref)) throw gitFailure();
  const repo = parsed.pathname.slice(1);
  const label = encodeURIComponent(ref);
  if (parsed.hostname === 'github.com' && repo.split('/').length === 2) return {
    commit: new URL('https://api.github.com/repos/' + repo + '/commits/' + label),
    zip: (sha: string) => new URL('https://codeload.github.com/' + repo + '/zip/' + sha),
  };
  if (parsed.hostname === 'gitlab.com') {
    const endpoint = 'https://gitlab.com/api/v4/projects/' + encodeURIComponent(repo) + '/repository/';
    return {
      commit: new URL(endpoint + 'commits/' + label),
      zip: (sha: string) => new URL(endpoint + 'archive.zip?sha=' + sha),
    };
  }
  throw new PackError('PACK_GIT_HOST', '当前内置传输支持 GitHub 与 GitLab 公开仓库');
}

export function createPublicGitAdapter(read: Reader = readPublic): GitArchiveAdapter {
  async function latestRef(url: string, ref?: string): Promise<string> {
    const data = await read(gitLocation(url, ref).commit, 1024 * 1024);
    if (data.length > 1024 * 1024) rejectSize();
    const meta = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
    return revisionSchema.parse(meta.sha ?? meta.id);
  }
  return {
    latestRef,
    async readArchive(url, ref) {
      const revision = await latestRef(url, ref);
      const archive = await read(gitLocation(url, ref).zip(revision), MAX_PACK_BYTES);
      return { archive, revision };
    },
  };
}
