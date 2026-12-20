import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TransferOptions } from '@nova/plugin-sdk';
import { buildColabCmdSnippet, runWslScript, shellQuote, winPathToWsl } from './wslTransport.js';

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

function readExactSync(fd: number, buf: Buffer, offset: number, length: number, position: number): number {
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, offset + total, length - total, position + total);
    if (n === 0) break;
    total += n;
  }
  return total;
}

function renameWithRetrySync(src: string, dst: string): void {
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

export async function uploadFileSmart(opts: {
  distro: string;
  sessionName: string;
  accountId?: string;
  colabPath?: string;
  proxyUrl?: string;
  localPath: string;
  remotePath: string;
  withSlotRead?: <T>(fn: () => Promise<T>) => Promise<T>;
  runRemoteBash: (script: string, timeoutMs?: number, ignoreCancel?: boolean) => Promise<{ ok: boolean; error?: string }>;
  transfer?: TransferOptions;
}): Promise<void> {
  const stat = fs.statSync(opts.localPath);
  const expectedSha = await sha256File(opts.localPath);
  const header = buildColabCmdSnippet(opts.sessionName, opts.accountId, opts.colabPath, opts.proxyUrl);
  const wrapSlot = <T>(fn: () => Promise<T>): Promise<T> => (opts.withSlotRead ? opts.withSlotRead(fn) : fn());

  if (stat.size <= CHUNK_SIZE_BYTES) {
    if (opts.transfer?.signal?.aborted) throw new Error('上传已取消');
    const mk = await opts.runRemoteBash(`mkdir -p "$(dirname ${shellQuote(opts.remotePath)})"`, 30_000);
    if (!mk.ok) throw new Error(`创建远端目录失败：${mk.error || ''}`);

    const wslSrc = winPathToWsl(opts.localPath);
    const up = await wrapSlot(() =>
      runWslScript(
        opts.distro,
        `${header}\n${buildColabUploadCommand(opts.sessionName, wslSrc, opts.remotePath)}`,
        { timeoutMs: 300_000, signal: opts.transfer?.signal },
      ),
    );
    if (!up.ok) throw new Error(up.stderr || up.stdout || '文件上传失败');
    const verify = await opts.runRemoteBash(buildRemoteSha256VerifyCmd(expectedSha, opts.remotePath), 60_000);
    if (!verify.ok) throw new Error(`上传 SHA-256 校验失败：${verify.error || ''}`);
    opts.transfer?.onProgress?.({ transferredBytes: stat.size, totalBytes: stat.size, chunkIndex: 1, totalChunks: 1 });
    return;
  }

  const totalChunks = Math.ceil(stat.size / CHUNK_SIZE_BYTES);
  const transferId = crypto.randomBytes(4).toString('hex');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `nova-up-${transferId}-`));
  try {
    const fd = fs.openSync(opts.localPath, 'r');
    try {
      for (let i = 0; i < totalChunks; i++) {
        if (opts.transfer?.signal?.aborted) throw new Error('上传已取消');
        const chunkLen = Math.min(CHUNK_SIZE_BYTES, stat.size - i * CHUNK_SIZE_BYTES);
        const buf = Buffer.alloc(chunkLen);
        const bytesRead = readExactSync(fd, buf, 0, chunkLen, i * CHUNK_SIZE_BYTES);
        const localPart = path.join(tmpDir, `part_${String(i).padStart(4, '0')}`);
        fs.writeFileSync(localPart, bytesRead === chunkLen ? buf : buf.subarray(0, bytesRead));
        const remotePart = `/content/_up_${transferId}_${String(i).padStart(4, '0')}`;

        let lastErr = '';
        for (let retry = 1; retry <= 3; retry++) {
          if (opts.transfer?.signal?.aborted) throw new Error('上传已取消');
          const r = await wrapSlot(() =>
            runWslScript(
              opts.distro,
              `${header}\n${buildColabUploadCommand(opts.sessionName, winPathToWsl(localPart), remotePart)}`,
              { timeoutMs: 300_000, signal: opts.transfer?.signal },
            ),
          );
          if (r.ok) {
            lastErr = '';
            break;
          }
          lastErr = r.stderr || r.stdout;
        }
        if (lastErr) throw new Error(`分片 ${i + 1}/${totalChunks} 上传失败：${lastErr}`);
        opts.transfer?.onProgress?.({
          transferredBytes: Math.min(stat.size, (i + 1) * CHUNK_SIZE_BYTES),
          totalBytes: stat.size,
          chunkIndex: i + 1,
          totalChunks,
        });
      }
    } finally {
      fs.closeSync(fd);
    }

    const assemble = await opts.runRemoteBash(
      `set -euo pipefail
mkdir -p "$(dirname ${shellQuote(opts.remotePath)})"
cat /content/_up_${transferId}_* > ${shellQuote(opts.remotePath)}
rm -f /content/_up_${transferId}_*
${buildRemoteSha256VerifyCmd(expectedSha, opts.remotePath)}`,
      180_000,
    );
    if (!assemble.ok) throw new Error(`远端分片合并校验失败：${assemble.error || ''}`);
  } catch (err) {
    await opts.runRemoteBash(`rm -f /content/_up_${transferId}_*`, 30_000, true).catch(() => {});
    throw err;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function downloadFileSmart(opts: {
  distro: string;
  sessionName: string;
  accountId?: string;
  colabPath?: string;
  proxyUrl?: string;
  remotePath: string;
  localPath: string;
  withSlotRead?: <T>(fn: () => Promise<T>) => Promise<T>;
  runRemoteBash: (script: string, timeoutMs?: number, ignoreCancel?: boolean) => Promise<{ ok: boolean; stdout?: string; error?: string }>;
  transfer?: TransferOptions;
}): Promise<void> {
  fs.mkdirSync(path.dirname(opts.localPath), { recursive: true });
  const header = buildColabCmdSnippet(opts.sessionName, opts.accountId, opts.colabPath, opts.proxyUrl);
  const transferId = crypto.randomBytes(4).toString('hex');
  const wrapSlot = <T>(fn: () => Promise<T>): Promise<T> => (opts.withSlotRead ? opts.withSlotRead(fn) : fn());

  const prep = await opts.runRemoteBash(
    `set -euo pipefail
SZ=$(stat -c%s ${shellQuote(opts.remotePath)})
SHA=$(sha256sum ${shellQuote(opts.remotePath)} | awk '{print $1}')
echo "NOVA_META:$SZ:$SHA"
if [ "$SZ" -gt ${CHUNK_SIZE_BYTES} ]; then
  split -b ${CHUNK_SIZE_BYTES} -d -a 4 ${shellQuote(opts.remotePath)} /content/_dl_${transferId}_
  ls -1 /content/_dl_${transferId}_* | wc -l | awk '{print "NOVA_PARTS:"$1}'
else
  echo "NOVA_PARTS:1"
fi`,
    180_000,
  );
  if (!prep.ok) throw new Error(`远端文件切片失败：${prep.error || ''}`);
  const out = prep.stdout || '';
  const metaMatch = out.match(/NOVA_META:(\d+):([0-9a-f]{64})/i);
  const partsMatch = out.match(/NOVA_PARTS:(\d+)/);
  if (!metaMatch || !partsMatch) throw new Error('无法解析远端文件元信息');

  const totalBytes = Number(metaMatch[1]);
  const expectedSha = metaMatch[2]!.toLowerCase();
  const totalParts = Number(partsMatch[1]);

  if (totalParts === 1) {
    if (opts.transfer?.signal?.aborted) throw new Error('下载已取消');
    const tmpSingle = `${opts.localPath}.part-${transferId}`;
    try {
      const dl = await wrapSlot(() =>
        runWslScript(
          opts.distro,
          `${header}\n${buildColabDownloadCommand(opts.sessionName, opts.remotePath, winPathToWsl(tmpSingle))}`,
          { timeoutMs: 300_000, signal: opts.transfer?.signal },
        ),
      );
      if (!dl.ok) throw new Error(dl.stderr || dl.stdout || '文件下载失败');
      const actualSha = await sha256File(tmpSingle);
      if (actualSha !== expectedSha) throw new Error('下载文件 SHA-256 校验不匹配');
      renameWithRetrySync(tmpSingle, opts.localPath);
      opts.transfer?.onProgress?.({ transferredBytes: totalBytes, totalBytes, chunkIndex: 1, totalChunks: 1 });
      return;
    } catch (err) {
      try {
        fs.rmSync(tmpSingle, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `nova-dl-${transferId}-`));
  const tmpJoined = `${opts.localPath}.part-${transferId}`;
  const outStream = fs.createWriteStream(tmpJoined);
  let streamErr: Error | null = null;
  outStream.on('error', (err) => {
    streamErr = err;
  });

  try {
    let written = 0;
    for (let i = 0; i < totalParts; i++) {
      if (opts.transfer?.signal?.aborted) throw new Error('下载已取消');
      if (streamErr) throw streamErr;
      const remotePart = `/content/_dl_${transferId}_${String(i).padStart(4, '0')}`;
      const localPart = path.join(tmpDir, `part_${String(i).padStart(4, '0')}`);

      let lastErr = '';
      for (let retry = 1; retry <= 3; retry++) {
        if (opts.transfer?.signal?.aborted) throw new Error('下载已取消');
        const r = await wrapSlot(() =>
          runWslScript(
            opts.distro,
            `${header}\n${buildColabDownloadCommand(opts.sessionName, remotePart, winPathToWsl(localPart))}`,
            { timeoutMs: 300_000, signal: opts.transfer?.signal },
          ),
        );
        if (r.ok && fs.existsSync(localPart)) {
          lastErr = '';
          break;
        }
        lastErr = r.stderr || r.stdout || '下载分片文件未生成';
      }
      if (lastErr) throw new Error(`分片 ${i + 1}/${totalParts} 下载失败：${lastErr}`);
      await appendFileToStream(localPart, outStream, () => streamErr);
      written += fs.statSync(localPart).size;
      fs.rmSync(localPart, { force: true });
      opts.transfer?.onProgress?.({ transferredBytes: written, totalBytes, chunkIndex: i + 1, totalChunks: totalParts });
    }

    await new Promise<void>((resolve, reject) => {
      if (streamErr) return reject(streamErr);
      outStream.once('error', reject);
      outStream.end(() => resolve());
    });

    const actualSha = await sha256File(tmpJoined);
    if (actualSha !== expectedSha) throw new Error('分片合并后 SHA-256 校验不匹配');
    renameWithRetrySync(tmpJoined, opts.localPath);
  } catch (err) {
    await closeStreamQuietly(outStream);
    try {
      fs.rmSync(tmpJoined, { force: true });
    } catch {
      // ignore EBUSY on Windows
    }
    throw err;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await opts.runRemoteBash(`rm -f /content/_dl_${transferId}_*`, 30_000, true).catch(() => {});
  }
}

function closeStreamQuietly(stream: fs.WriteStream): Promise<void> {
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

function appendFileToStream(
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
