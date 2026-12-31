import fs from 'node:fs';
import path from 'node:path';
import { datasetDeleteTag } from './datasetDeletion.js';
import { albumSidecars, isMedia, type ArchiveFile } from './archiveLayout.js';
import { MAX_ARCHIVE_BYTES, MAX_ARCHIVE_FILES } from './archiveImport.js';
import { MAX_CAPTION_BYTES } from './captionFs.js';
import { isSameOrNested, normalizePathForCmp, resolveSingleSegmentChild } from './pathSafety.js';
import { MAX_SCAN_DEPTH } from './utils.js';

type Addition = {
  id: string; root: string; identity: string; sourcePath: string; folder?: string;
  getRoot: () => string; guard: () => Promise<void>; signal: AbortSignal;
};
type Source = ArchiveFile & { stat: fs.BigIntStats };
export class AlbumFolderConflict extends Error {}
const unchanged = (a: fs.BigIntStats, b: fs.BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const sameFile = (a: fs.BigIntStats, b: fs.BigIntStats) =>
  b.isFile() && b.nlink === 1n && unchanged(a, b) && a.size === b.size &&
  a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const samePath = (a: string, b: string) => normalizePathForCmp(a) === normalizePathForCmp(b);
const sourceChanged = () => new Error('源文件夹在复制期间发生了变化，请重新选择。');
const targetChanged = () => new Error('相册已变更或不是本机副本，请刷新相册后重试。');

async function scan(origin: string, signal: AbortSignal) {
  const files: Source[] = [];
  const seen = new Set<string>();
  let entries = 0;
  async function visit(dir: string, prefix: string, depth: number) {
    signal.throwIfAborted();
    if (depth >= MAX_SCAN_DEPTH) throw new Error('文件夹层级过深，请选择更靠近素材的文件夹。');
    if (!samePath(await fs.promises.realpath(dir), dir)) throw sourceChanged();
    const stream = await fs.promises.opendir(dir);
    for await (const entry of stream) {
      signal.throwIfAborted();
      if (++entries > MAX_ARCHIVE_FILES) throw new Error('单次最多检查 20,000 个文件和子目录，请分批导入。');
      if (entry.isSymbolicLink()) throw new Error('源文件夹含有链接，请选择无链接的文件夹。');
      if (entry.name.startsWith('.') || (entry.isDirectory() && entry.name.startsWith('_'))) continue;
      const location = resolveSingleSegmentChild(dir, entry.name);
      if (!location || /[. ]$/.test(entry.name)) throw new Error('源文件夹包含无法使用的文件名。');
      const key = prefix + entry.name;
      const folded = key.normalize('NFC').toLowerCase();
      if (seen.has(folded)) throw new Error('源文件夹包含同名路径，请先区分文件名。');
      seen.add(folded);
      const stat = await fs.promises.lstat(location, { bigint: true });
      if (stat.isSymbolicLink() || !samePath(await fs.promises.realpath(location), location)) throw sourceChanged();
      if (stat.isDirectory()) await visit(location, key + '/', depth + 1);
      else if (!stat.isFile() || stat.nlink !== 1n) throw new Error('源文件夹含有硬链接或特殊文件。');
      else files.push({ key, location, stat });
    }
  }
  await visit(origin, '', 0);
  const media = files.filter(isMedia);
  if (!media.length) throw new Error('没有找到支持的图片或视频，请检查素材文件夹。');
  const { wanted, count } = albumSidecars(files, media);
  const plan = new Map<Source, string>(media.map(file => [file, file.key]));
  for (const file of files) {
    const sidecar = wanted.get(file);
    if (!sidecar) continue;
    const caption = /\.txt$/i.test(sidecar);
    if (Number(file.stat.size) > (caption ? MAX_CAPTION_BYTES : 2048))
      throw new Error(caption ? '标注文件超过 2 MiB，请检查后重试。' : '视频片段记录超过 2 KiB，请检查后重试。');
    plan.set(file, sidecar);
  }
  let bytes = 0;
  for (const file of plan.keys()) {
    bytes += Number(file.stat.size);
    if (bytes > MAX_ARCHIVE_BYTES) throw new Error('单次添加的素材超过 2 GiB，请分批导入。');
  }
  return { plan, count };
}

// Copy no more than the measured bytes, even if the file grows while being read.
async function copy(file: Source, dest: string, buffer: Buffer, signal: AbortSignal) {
  if (!samePath(await fs.promises.realpath(file.location), file.location)) throw sourceChanged();
  const input = await fs.promises.open(file.location, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!sameFile(file.stat, await input.stat({ bigint: true }))) throw sourceChanged();
    const output = await fs.promises.open(dest, 'wx', 0o600);
    try {
      let remaining = Number(file.stat.size);
      while (remaining) {
        signal.throwIfAborted();
        const { bytesRead } = await input.read(buffer, 0, Math.min(remaining, buffer.length), null);
        if (!bytesRead) throw sourceChanged();
        await output.writeFile(buffer.subarray(0, bytesRead));
        remaining -= bytesRead;
      }
      if (!sameFile(file.stat, await input.stat({ bigint: true })) ||
          !sameFile(file.stat, await fs.promises.lstat(file.location, { bigint: true }))) throw sourceChanged();
      if ((await output.stat({ bigint: true })).size !== file.stat.size) throw new Error('未完整写入素材，请重试。');
      await output.sync();
    } finally { await output.close(); }
  } finally { await input.close(); }
}

export async function appendAlbumFolder(options: Addition) {
  const { id, root, identity, getRoot, sourcePath, guard, signal } = options;
  const raw = sourcePath.trim().replace(/^"([^"]+)"$/, '$1');
  if (!path.isAbsolute(raw) || /^[\\/]{2}/.test(raw) || /[\x00-\x1f]/.test(raw) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(raw))) throw new Error('请填写本机文件夹的完整路径。');
  const source = path.resolve(raw);
  const container = path.dirname(root);
  const folder = options.folder?.trim() || path.basename(source);
  const dest = resolveSingleSegmentChild(root, folder);
  if (!dest || folder.length > 80 || /^[._]|[. ]$/.test(folder) || /^(source|target|captions)$/i.test(folder))
    throw new Error('请换一个有效的子文件夹名，避开 source、target 和 captions。');
  if (!path.basename(source)) throw new Error('请选择含有素材的文件夹，不能导入整个磁盘。');

  // Bind both the initial check and the publish to the exact folder seen in the album.
  // A linked album must never cause a copy into its external source directory.
  const checkTarget = () => {
    signal.throwIfAborted();
    const base = getRoot();
    if (path.basename(root) !== id || !samePath(fs.realpathSync.native(base), container) ||
        datasetDeleteTag(base, id, 'folder') !== identity) throw targetChanged();
    if (fs.lstatSync(dest, { throwIfNoEntry: false }))
      throw new AlbumFolderConflict('相册内已有同名文件或文件夹。换一个子文件夹名即可保留两份。');
  };
  await guard();
  checkTarget();
  if (isSameOrNested(source, getRoot())) throw new Error('素材文件夹与数据集目录不能相同或相互嵌套。');
  const state = await fs.promises.lstat(source, { bigint: true }).catch(() => undefined);
  if (!state?.isDirectory() || state.isSymbolicLink()) throw new Error('找不到本机文件夹，或所选路径是链接。');
  const origin = await fs.promises.realpath(source);
  if (!unchanged(state, await fs.promises.lstat(origin, { bigint: true }))) throw sourceChanged();
  if (!path.basename(origin) || isSameOrNested(origin, container) || /^[\\/]{2}/.test(origin))
    throw new Error('请选择数据集目录以外的本机文件夹，目录之间不能相互嵌套。');
  const { plan, count } = await scan(origin, signal);
  checkTarget();
  const stage = await fs.promises.mkdtemp(path.join(container, '.album-copy-'));
  const owner = await fs.promises.lstat(stage, { bigint: true });
  const ours = () => {
    const now = fs.lstatSync(stage, { bigint: true, throwIfNoEntry: false });
    return now?.isDirectory() && unchanged(owner, now) && samePath(fs.realpathSync.native(stage), stage);
  };
  const created = new Set<string>();
  async function prepareParent(key: string) {
    if (!unchanged(owner, await fs.promises.lstat(stage, { bigint: true })) ||
        !samePath(await fs.promises.realpath(stage), stage)) throw targetChanged();
    let parent = stage;
    for (const part of key.split('/').slice(0, -1)) {
      const next = path.join(parent, part);
      if (!created.has(normalizePathForCmp(next))) {
        await fs.promises.mkdir(next);
        created.add(normalizePathForCmp(next));
      }
      if (!samePath(await fs.promises.realpath(next), next)) throw targetChanged();
      parent = next;
    }
  }
  let published = false;
  try {
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (const [file, key] of plan) {
      signal.throwIfAborted();
      if (Buffer.from(folder + '/' + key).toString('base64url').length >= 512)
        throw new Error('素材路径过长，请缩短文件名或文件夹名。');
      await prepareParent(key);
      await copy(file, path.join(stage, ...key.split('/')), buffer, signal);
    }
    if (!unchanged(state, await fs.promises.lstat(source, { bigint: true })) ||
        !samePath(await fs.promises.realpath(source), origin)) throw sourceChanged();
    await guard();
    checkTarget();
    if (!ours()) throw targetChanged();
    fs.renameSync(stage, dest);
    published = true;
    return { id, folder, count };
  } finally {
    if (!published && ours()) await fs.promises.rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}
