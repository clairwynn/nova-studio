import crypto from 'node:crypto';
import fs from 'node:fs';
import { shellQuote } from './wslTransport.js';

export const CHUNK_SIZE_BYTES = 12 * 1024 * 1024; // 12 MiB

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('error', reject);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

export function buildRemoteSha256VerifyCmd(expectedSha: string, remotePath: string): string {
  return `printf '%s  %s\\n' ${shellQuote(expectedSha)} ${shellQuote(remotePath)} | sha256sum -c -`;
}

export function buildColabUploadCommand(sessionName: string, wslSrc: string, remotePath: string): string {
  return `"\${COLAB_CMD[@]}" upload -s ${shellQuote(sessionName)} ${shellQuote(wslSrc)} ${shellQuote(remotePath)}`;
}

export function buildColabDownloadCommand(sessionName: string, remotePath: string, wslDest: string): string {
  return `"\${COLAB_CMD[@]}" download -s ${shellQuote(sessionName)} ${shellQuote(remotePath)} ${shellQuote(wslDest)}`;
}

export function readExactSync(fd: number, buf: Buffer, offset: number, length: number, position: number): number {
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, offset + total, length - total, position + total);
    if (n === 0) break;
    total += n;
  }
  return total;
}

export function renameWithRetrySync(src: string, dst: string): void {
  const retryable = new Set(['EPERM', 'EACCES', 'EBUSY']);
  let lastErr: unknown = null;
  for (let i = 0; i < 5; i++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !retryable.has(code) || i === 4) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (i + 1));
    }
  }
  throw lastErr;
}

export function closeStreamQuietly(stream: fs.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    if (stream.closed || stream.destroyed) return resolve();
    const timer = setTimeout(resolve, 1_500);
    stream.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
    stream.destroy();
  });
}

export function appendFileToStream(
  srcPath: string,
  dest: fs.WriteStream,
  getErr: () => Error | null,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const existingErr = getErr();
    if (existingErr) return reject(existingErr);
    const rs = fs.createReadStream(srcPath);
    const onDestErr = (e: Error) => {
      rs.destroy();
      reject(e);
    };
    dest.once('error', onDestErr);
    rs.on('error', (e) => {
      dest.off('error', onDestErr);
      reject(e);
    });
    rs.on('end', () => {
      dest.off('error', onDestErr);
      resolve();
    });
    rs.pipe(dest, { end: false });
  });
}
