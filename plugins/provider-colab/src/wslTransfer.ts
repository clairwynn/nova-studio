import crypto from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TransferOptions } from '@stelaxis/plugin-sdk';
import { buildColabCmdSnippet, runWslScript, shellQuote, winPathToWsl } from './wslTransport.js';
import {
  appendFileToStream, buildColabDownloadCommand, buildColabUploadCommand, buildRemoteSha256VerifyCmd,
  CHUNK_SIZE_BYTES, closeStreamQuietly, readExactSync, renameWithRetrySync, sha256File,
} from './transferFiles.js';
export {
  CHUNK_SIZE_BYTES, sha256File, buildRemoteSha256VerifyCmd, buildColabUploadCommand, buildColabDownloadCommand,
} from './transferFiles.js';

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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `stelaxis-up-${transferId}-`));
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
echo "STELAXIS_META:$SZ:$SHA"
if [ "$SZ" -gt ${CHUNK_SIZE_BYTES} ]; then
  split -b ${CHUNK_SIZE_BYTES} -d -a 4 ${shellQuote(opts.remotePath)} /content/_dl_${transferId}_
  ls -1 /content/_dl_${transferId}_* | wc -l | awk '{print "STELAXIS_PARTS:"$1}'
else
  echo "STELAXIS_PARTS:1"
fi`,
    180_000,
  );
  if (!prep.ok) throw new Error(`远端文件切片失败：${prep.error || ''}`);
  const out = prep.stdout || '';
  const metaMatch = out.match(/STELAXIS_META:(\d+):([0-9a-f]{64})/i);
  const partsMatch = out.match(/STELAXIS_PARTS:(\d+)/);
  if (!metaMatch || !partsMatch) throw new Error('无法解析远端文件元信息');

  const pace=async(bytes:number,since:number)=>{
    const mbps=opts.transfer?.maxMBps;
    if(mbps&&Number.isFinite(mbps)&&mbps>0){
      const delay=bytes*1000/(mbps*1024**2)-(Date.now()-since);
      if(delay>0)await sleep(delay,undefined,{signal:opts.transfer?.signal});
    }
    opts.transfer?.signal?.throwIfAborted();
  };
  const totalBytes = Number(metaMatch[1]);
  const expectedSha = metaMatch[2]!.toLowerCase();
  const totalParts = Number(partsMatch[1]);

  if (totalParts === 1) {
    if (opts.transfer?.signal?.aborted) throw new Error('下载已取消');
    const tmpSingle = `${opts.localPath}.part-${transferId}`;
    try {
      const since=Date.now();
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
      await pace(totalBytes,since);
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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `stelaxis-dl-${transferId}-`));
  const tmpJoined = `${opts.localPath}.part-${transferId}`;
  const outStream = fs.createWriteStream(tmpJoined);
  let streamErr: Error | null = null;
  outStream.on('error', (err) => {
    streamErr = err;
  });

  try {
    let written = 0;
    for (let i = 0; i < totalParts; i++) {
      const since=Date.now();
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
      const partBytes=fs.statSync(localPart).size;
      written += partBytes;
      await pace(partBytes,since);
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
