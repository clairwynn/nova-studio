import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { PluginContext } from '@stelaxis/plugin-sdk';
import { isPathContainedReal, resolveSingleSegmentChild } from './pathSafety.js';

export function mediaFile(root: string, key: string, system = false, rootVerified = false) {
  const parts = key.split('/');
  if (parts.length > 36 || key.includes('\\')) throw new Error('素材路径无效');
  let target = root;
  for (const [i, part] of parts.entries()) {
    const file = resolveSingleSegmentChild(target, part);
    if (!file || /[. ]$/.test(part) || part.startsWith('.') ||
        (!system && i < parts.length - 1 && part.startsWith('_'))) throw new Error('素材路径不可用');
    const state = fs.lstatSync(file, { throwIfNoEntry: false });
    if (state && (state.isSymbolicLink() || (!rootVerified && !isPathContainedReal(root, file)) ||
        (i < parts.length - 1 ? !state.isDirectory() : !state.isFile() || state.nlink > 1))) {
      throw new Error('不允许链接或异常素材文件');
    }
    target = file;
  }
  return target;
}

export const checksum = (bytes: Uint8Array) => crypto.createHash('sha256').update(bytes).digest('hex');
export function token(file: string) {
  const s = fs.statSync(file, { bigint:true });
  return checksum(Buffer.from([s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join('-')));
}

export async function writable(ctx: PluginContext, id: string) {
  if (!ctx.registry.listResourceRefs) throw new Error('无法确认资源引用');
  const refs = await ctx.registry.listResourceRefs('dataset',id);
  if (refs.length) throw new Error('数据集正在使用 · ' + [...new Set(refs.map(r=>r.refLabel))].join('、'));
}

/** Link an exclusive staged file into place. No destination can be replaced by this operation. */
export async function publishNew(target: string, bytes: Uint8Array) {
  await fs.promises.mkdir(path.dirname(target),{recursive:true});
  const temp = path.join(path.dirname(target), '.' + crypto.randomUUID() + '.part');
  const handle = await fs.promises.open(temp,'wx',0o600);
  try {
    try { await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
    if (checksum(await fs.promises.readFile(temp)) !== checksum(bytes)) throw new Error('文件写入校验失败');
    try { await fs.promises.link(temp,target); }
    catch(error){
      if(!['ENOTSUP','EOPNOTSUPP','EXDEV','EPERM','EINVAL','ENOSYS','EMLINK'].includes((error as NodeJS.ErrnoException).code??''))
        throw error;
      await fs.promises.copyFile(temp,target,fs.constants.COPYFILE_EXCL);
      const copied = await fs.promises.open(target,'r+');
      try { await copied.sync(); } finally { await copied.close(); }
    }
  } finally {
    await fs.promises.rm(temp,{force:true});
  }
}
