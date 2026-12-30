import {includesCredentials} from './urlCredentials.js';
import type { ModelAssetRole } from '@stelaxis/plugin-sdk';
import type { CloudSourceType, ModelSourceCategory } from './types.js';

const SHELL_RE = /[;|&$`><\n\r'"\u0000-\u001f\u007f]/;
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const REV_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const SAFE_SEG_RE = /^[A-Za-z0-9._@+-]+$/;
const SHA_RE = /^[0-9a-f]{64}$/i;
const BLOCKED_HOSTS = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback', 'metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data']);
export const EMPTY_FORM = { id: '', name: '', category: 'base_model' as ModelSourceCategory, role: 'transformer' as ModelAssetRole, sourceType: 'huggingface' as CloudSourceType, repoOrUrl: '', revision: 'main', filename: '', sha256: '', approxBytes: '', fileCount: '', precision: '', architecture: '', tags: '', requiresAuth: false };
export type DraftForm = typeof EMPTY_FORM;

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return null;
  const nums = parts.map(Number);
  return nums.some((n) => n < 0 || n > 255) ? null : [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}
function isBlockedV4(v4: readonly [number, number, number, number]): boolean {
  const [a, b] = v4;
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0));
}
function isPrivateHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h || BLOCKED_HOSTS.has(h) || /^(?:\d+|0x[0-9a-f]+)$/i.test(h) || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const v4 = parseIpv4(h);
  if (v4) return isBlockedV4(v4);
  if (!h.includes(':')) return false;
  let norm = h.split('%')[0] ?? '';
  const lc = norm.lastIndexOf(':'), tail = norm.slice(lc + 1);
  if (tail.includes('.')) { const tv = parseIpv4(tail); if (!tv) return true; norm = `${norm.slice(0, lc + 1)}${((tv[0] << 8) | tv[1]).toString(16)}:${((tv[2] << 8) | tv[3]).toString(16)}`; }
  const halves = norm.split('::');
  if (halves.length > 2) return true;
  const l = halves[0] ? halves[0].split(':') : [], r = halves[1] ? halves[1].split(':') : [], miss = halves.length === 2 ? 8 - l.length - r.length : 0;
  const all = miss < 0 || (halves.length === 1 && l.length !== 8) ? null : [...l, ...Array.from({ length: miss }, () => '0'), ...r];
  if (!all || all.some((s) => !/^[0-9a-f]{1,4}$/.test(s))) return true;
  const g = all.map((s) => Number.parseInt(s, 16)), g0 = g[0]!, g5 = g[5]!, g6 = g[6]!, g7 = g[7]!;
  if ((g.slice(0, 6).every((n) => n === 0) && g6 === 0 && g7 <= 1) || (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) return true;
  return g.slice(0, 5).every((n) => n === 0) && (g5 === 0xffff || g5 === 0) && isBlockedV4([(g6 >> 8) & 255, g6 & 255, (g7 >> 8) & 255, g7 & 255]);
}
function validateUrl(raw: string, allowed?: readonly string[]): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return '仅支持 HTTPS 链接';
    if (includesCredentials(u)) return '请使用源站凭据设置，链接不能携带密钥';
    if (u.username || u.password) return '禁止在链接中内嵌账号密码';
    if (isPrivateHost(u.hostname)) return '禁止访问内网、回环或元数据地址';
    const host = u.hostname.toLowerCase();
    if (allowed && !allowed.some((d) => host === d || host.endsWith(`.${d}`))) return `仅支持域名：${allowed.join(' / ')}`;
    const badPath = u.pathname.split('/').some((seg) => { if (!seg) return false; try { const d = decodeURIComponent(seg); return d.includes('..') || d.includes('/') || d.includes('\\') || d.includes('\0'); } catch { return true; } });
    return badPath ? '链接路径禁止包含穿越段' : null;
  } catch { return '请输入合法的 URL'; }
}
export function validateDraft(form: DraftForm): string | null {
  const name = form.name.trim(), id = form.id.trim(), target = form.repoOrUrl.trim(), rev = form.revision.trim(), file = form.filename.trim(), sha = form.sha256.trim();
  if (!name) return '请填写模型名称';
  if (name.length > 80) return '模型名称不能超过 80 字符';
  if (id && !ID_RE.test(id)) return 'ID 仅允许小写字母、数字、点、下划线和连字符';
  if (!target) return '请填写仓库 ID 或下载链接';
  if (SHELL_RE.test(target.replace(/&(?=[a-zA-Z0-9_.-]+=)/g, '')) || /\s/.test(target)) return '源地址包含非法字符';
  if (form.sourceType === 'direct_url') {
    const err = validateUrl(target); if (err) return err;
  } else if (form.sourceType === 'civitai') {
    if (!/^(?:civitai:)?\d{1,12}$/i.test(target)) {
      const err = validateUrl(target, ['civitai.com']); if (err) return err;
    }
  } else if (REPO_RE.test(target)) {
    if (target.includes('..')) return '仓库 ID 禁止包含 ..';
  } else {
    const err = validateUrl(target, form.sourceType === 'huggingface' ? ['huggingface.co', 'hf-mirror.com'] : ['modelscope.cn']); if (err) return err;
    const segs = new URL(target).pathname.split('/').filter(Boolean);
    const repoSegs = form.sourceType === 'modelscope' && segs[0] === 'models' ? segs.slice(1) : segs;
    if (repoSegs.length < 2) return '仓库 URL 缺少 owner/repo 路径';
  }
  if (rev && (SHELL_RE.test(rev) || /\s/.test(rev) || !REV_RE.test(rev) || rev.includes('..') || rev.startsWith('-') || rev.startsWith('/') || rev.endsWith('/'))) return '分支或版本号包含非法字符';
  if (file && (SHELL_RE.test(file) || file.includes('\\') || file.startsWith('/') || /^[A-Za-z]:/.test(file) || file.split('/').some((s) => !s || s === '.' || s.includes('..') || !SAFE_SEG_RE.test(s)))) return '文件名必须为安全相对路径';
  if (form.sourceType === 'direct_url' && form.requiresAuth) return '请选择支持凭据的源站';
  const approx = form.approxBytes.trim();
  if (approx && (!/^\d+$/.test(approx) || !Number.isSafeInteger(Number(approx)) || Number(approx) < 1)) return '预计字节数必须为正整数';
  const count = form.fileCount.trim();
  if (count && (!/^\d+$/.test(count) || !Number.isSafeInteger(Number(count)) || Number(count) < 1 || Number(count) > 1_000_000)) return '文件数必须为正整数';
  return sha && !SHA_RE.test(sha) ? 'SHA-256 必须为 64 位十六进制字符' : null;
}

