import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { logFact } from '@stelaxis/core';

const limit = 10 * 1024 * 1024;
const keep = 5;

export function handlerFailure(code: 'PLUGIN_HANDLER_FAILED' | 'CONTROL_HANDLER_FAILED', error: unknown) {
  try {
    const reason: unknown = error && typeof error === 'object'
      ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined;
    const cause = logFact(0, 'error', code, reason)?.cause;
    if (cause) return { code, cause };
  } catch { /* Ignore uninspectable extension errors. */ }
  return { code };
}

export function createServiceLog(filename: string) {
  let stream: FileHandle | undefined;
  let size = 0;
  let writing = Promise.resolve();
  let pendingSize = 0;

  async function open() {
    await fs.mkdir(path.dirname(filename), { recursive: true });
    const stat = await fs.lstat(filename).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (stat && !stat.isFile()) throw new Error('日志目标必须为普通文件');
    stream = await fs.open(filename, 'a', 0o600);
    size = (await stream.stat()).size;
  }

  const fileAt = (index: number) => index === 0 ? filename : `${filename}.${index}`;
  async function rotate() {
    await stream?.close();
    stream = undefined;
    for (let i = keep - 1; i >= 1; i--) {
      try { await fs.rename(fileAt(i - 1), fileAt(i)); }
      catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    }
    await open();
  }

  return {
    write(message: string) {
      try {
        const parsed: unknown = JSON.parse(message);
        if (!parsed || typeof parsed !== 'object') return;
        const { time, level, code, cause } = parsed as Record<string, unknown>;
        const severity = typeof level === 'number' && level >= 50 ? 'error' : level === 40 ? 'warn' : 'info';
        const event = logFact(time, severity, code, cause);
        if (!event) return;
        const line = Buffer.from(JSON.stringify({ ...event, module: 'server' }) + '\n');
        if (pendingSize + line.length > 1024 * 1024) return;
        pendingSize += line.length;
        writing = writing.then(async () => {
          if (!stream) await open();
          if (size + line.length > limit) await rotate();
          await stream?.writeFile(line);
          size += line.length;
        }).catch(() => undefined).finally(() => { pendingSize -= line.length; });
      } catch { /* Non-diagnostic logger input is ignored. */ }
    },
    async close() {
      await writing;
      await stream?.close().catch(() => undefined);
      stream = undefined;
    },
  };
}
