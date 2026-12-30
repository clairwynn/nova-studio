import { createHash, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Disposable } from '@stelaxis/plugin-sdk';

const active = new Map<string, number>();
const pattern = /^\.runtime-(\d+)-[a-f0-9]{24}$/;
const remove = (directory: string) => fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });

async function hashDirectory(root: string, relative: string, hash: Hash, depth = 0): Promise<void> {
  if (depth > 20) throw new Error('插件目录层级过深（超过 20 层）');
  const children = await fs.readdir(path.join(root, relative), { withFileTypes: true });
  for (const child of children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const key = path.join(relative, child.name);
    const filename = path.join(root, key);
    const item = await fs.lstat(filename);
    hash.update(JSON.stringify([key, item.isDirectory(), item.isDirectory() ? 0 : item.size]));
    if (item.isDirectory()) await hashDirectory(root, key, hash, depth + 1);
    else if (item.isFile()) {
      for await (const chunk of createReadStream(filename)) hash.update(chunk as Buffer);
    } else throw new Error('插件运行目录包含符号链接或特殊文件');
  }
}

async function digest(root: string) {
  const hash = createHash('sha256');
  await hashDirectory(root, '', hash);
  return hash.digest('hex').slice(0, 24);
}

export async function clearOrphanPluginSnapshots(directory: string) {
  const children = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const child of children) {
    const owner = pattern.exec(child.name)?.[1];
    if (!owner || !child.isDirectory()) continue;
    const target = path.join(directory, child.name);
    if (active.has(target)) continue;
    let gone = Number(owner) === process.pid;
    if (!gone) {
      try { process.kill(Number(owner), 0); }
      catch (error) { gone = error instanceof Error && 'code' in error && error.code === 'ESRCH'; }
    }
    if (gone) await remove(target).catch(() => undefined);
  }
}

export async function snapshotExternalServerRoot(
  sourcePath: string, userPluginsDir: string, pluginId: string,
): Promise<Disposable & { root: string }> {
  const parent = await fs.realpath(userPluginsDir);
  const original = await fs.realpath(sourcePath);
  if (path.dirname(original) !== parent || !(await fs.lstat(sourcePath)).isDirectory()) {
    throw new Error('外部插件运行目录不在用户插件根目录下');
  }
  const fingerprint = await digest(original);
  const workspace = path.join(parent, `.runtime-${process.pid}-${fingerprint}`);
  const root = path.join(workspace, pluginId);
  if (active.has(workspace)) {
    active.set(workspace, (active.get(workspace) ?? 0) + 1);
  } else {
    // Hash the finished copy too, so a source edited while copying is never
    // assigned the import URL of an earlier activation.
    await remove(workspace);
    try {
      await fs.mkdir(workspace);
      await fs.cp(original, root, { recursive: true, verbatimSymlinks: true });
      if (await digest(root) !== fingerprint) throw new Error('插件在准备运行目录时发生变更');
      active.set(workspace, 1);
    } catch (error) {
      await remove(workspace).catch(() => undefined);
      throw error;
    }
  }
  let discarded = false;
  return {
    root,
    dispose: async () => {
      if (discarded) return;
      discarded = true;
      const remaining = (active.get(workspace) ?? 1) - 1;
      if (remaining > 0) active.set(workspace, remaining);
      else {
        active.delete(workspace);
        await remove(workspace);
      }
    },
  };
}
