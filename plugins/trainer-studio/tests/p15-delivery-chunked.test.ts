import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComputeProvider, ComputeSession, ExecOptions, ExecResult } from '@stelaxis/plugin-sdk';
import { computeWeightFingerprint } from '../src/artifactPolicy.js';
import {
  collectRemoteDeliveryInventory,
  DELIVERY_CHUNK_BYTES,
  DELIVERY_STAGE_PREFIX,
  downloadAndVerifyDeliveryStaging,
  isSmokeArtifactPath,
  type DeliveryProgressInfo,
} from '../src/deliveryChunked.js';
import { validateSafetensorsFile } from '../src/safetensorsCheck.js';

const TMP_PREFIX = 'stelaxis-p15-dl-chunk-';
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function makeTmpDir(tag: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}${tag}-`));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Buf(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeExactSafetensors(totalBytes: number, fillByte = 0x42): Buffer {
  const dataBytes = totalBytes - 80;
  if (dataBytes <= 0) throw new Error(`totalBytes must be > 80, got ${totalBytes}`);
  const headerStr = JSON.stringify({ w: { dtype: 'U8', shape: [dataBytes], data_offsets: [0, dataBytes] } }).padEnd(72, ' ');
  const headerBuf = Buffer.from(headerStr, 'utf8');
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length));
  const payload = Buffer.alloc(dataBytes, fillByte);
  // Embed distinct non-uniform bytes at chunk boundaries to verify exact reassembly order
  for (let off = 0; off < payload.length; off += 1024 * 1024) {
    payload[off] = (fillByte + (off >> 20)) & 0xff;
  }
  return Buffer.concat([lenBuf, headerBuf, payload]);
}

function makeTruncatedSafetensors(declaredDataBytes = 256, actualDataBytes = 40): Buffer {
  const headerBuf = Buffer.from(JSON.stringify({ w: { dtype: 'U8', shape: [declaredDataBytes], data_offsets: [0, declaredDataBytes] } }), 'utf8');
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length));
  return Buffer.concat([lenBuf, headerBuf, Buffer.alloc(actualDataBytes, 0x11)]);
}

function makeStoredZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt32LE(data.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lfh, nameBuf, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    centrals.push(cd, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function toPosixBashPath(p: string): string {
  const fwd = p.replace(/\\/g, '/');
  const m = /^([A-Za-z]):\/(.*)$/.exec(fwd);
  return m ? `/${m[1]!.toLowerCase()}/${m[2]!}` : fwd;
}

function findBash(): string {
  for (const c of process.platform === 'win32' ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'] : ['/bin/bash', '/usr/bin/bash']) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('bash not found');
}

const mockSession: ComputeSession = {
  id: 'sess-p15-22',
  name: 'gpu-p15-22',
  providerId: 'mock.compute',
  hardware: 'L4',
  status: 'running',
};

interface VirtualRemoteProviderOptions {
  remoteOutputDir: string;
  remoteRunDir?: string;
  files: Record<string, Buffer>;
  runDirFiles?: Record<string, Buffer>;
  corruptChunkIndex?: number;
  truncateChunkIndex?: number;
  abortAtChunkIndex?: number;
  abortController?: AbortController;
  omitDownloadRelPath?: string;
  rawInventoryStdout?: string;
  onChunkDownload?: (remotePart: string, chunkIdx: number) => void;
}

function createVirtualInventoryProvider(opts: VirtualRemoteProviderOptions) {
  const remoteMap = new Map<string, Buffer>();
  const baseOut = opts.remoteOutputDir.replace(/\/+$/, '');
  const baseRun = opts.remoteRunDir?.replace(/\/+$/, '');
  for (const [rel, buf] of Object.entries(opts.files)) remoteMap.set(`${baseOut}/${rel}`, buf);
  for (const [rel, buf] of Object.entries(opts.runDirFiles ?? {})) {
    if (baseRun) remoteMap.set(`${baseRun}/${rel}`, buf);
  }
  const chunkStore = new Map<string, Buffer>();
  const execCalls: Array<{ script: string; opts?: ExecOptions }> = [];
  const downloadedPaths: string[] = [];

  const provider = {
    id: 'mock.compute',
    displayName: 'Virtual Inventory Mock',
    exec: async (_s: ComputeSession, script: string, execOpts?: ExecOptions): Promise<ExecResult> => {
      execCalls.push({ script, opts: execOpts });
      if (script.includes('STELAXIS_DELIVERY_INVENTORY:BEGIN')) {
        if (opts.rawInventoryStdout !== undefined) {
          return { ok: true, exitCode: 0, stdout: opts.rawInventoryStdout, stderr: '' };
        }
        const lines: string[] = ['STELAXIS_DELIVERY_INVENTORY:BEGIN'];
        for (const [rel, buf] of Object.entries(opts.files)) {
          const ext = path.posix.extname(rel).toLowerCase();
          const kind = ext === '.safetensors' || ext === '.pt' || ext === '.ckpt' ? 'weight' : rel.toLowerCase() === 'train.log' ? 'log' : 'sample';
          if (kind === 'log') lines.push(`STELAXIS_DELIVERY_INVENTORY:LOG:${buf.length}:${sha256Buf(buf)}:${baseOut}/${rel}`);
          else lines.push(`STELAXIS_DELIVERY_INVENTORY:FILE:${kind}:${buf.length}:${sha256Buf(buf)}:${rel}`);
        }
        for (const [rel, buf] of Object.entries(opts.runDirFiles ?? {})) {
          if (rel.toLowerCase() === 'train.log' && baseRun) {
            lines.push(`STELAXIS_DELIVERY_INVENTORY:LOG:${buf.length}:${sha256Buf(buf)}:${baseRun}/${rel}`);
          }
        }
        lines.push('STELAXIS_DELIVERY_INVENTORY:END');
        return { ok: true, exitCode: 0, stdout: lines.join('\n'), stderr: '' };
      }
      const splitMatch = /split -b (\d+) -d -a 4 '([^']+)' '([^']+)'/.exec(script);
      if (splitMatch) {
        const chunkSz = Number(splitMatch[1]), srcPath = splitMatch[2]!, prefix = splitMatch[3]!;
        const data = remoteMap.get(srcPath);
        if (!data) return { ok: false, exitCode: 1, stdout: '', stderr: `missing ${srcPath}`, error: `missing ${srcPath}` };
        let count = 0;
        for (let off = 0; off < data.length; off += chunkSz) {
          const slice = data.subarray(off, Math.min(data.length, off + chunkSz));
          chunkStore.set(`${prefix}${String(count).padStart(4, '0')}`, Buffer.from(slice));
          count += 1;
        }
        return { ok: true, exitCode: 0, stdout: `STELAXIS_SPLIT_PARTS:${count}\n`, stderr: '' };
      }
      if (script.startsWith('rm -f ')) {
        const rmMatch = /rm -f '([^']+)'\*/.exec(script);
        if (rmMatch?.[1]) {
          for (const key of Array.from(chunkStore.keys())) if (key.startsWith(rmMatch[1])) chunkStore.delete(key);
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    },
    downloadFile: async (_s: ComputeSession, remotePath: string, localPath: string, dlOpts?: { signal?: AbortSignal }) => {
      downloadedPaths.push(remotePath);
      if (opts.omitDownloadRelPath && remotePath.endsWith(`/${opts.omitDownloadRelPath}`)) return;
      const chunkMatch = /_(\d{4})$/.exec(remotePath);
      const chunkIdx = chunkMatch ? Number(chunkMatch[1]) : -1;
      if (chunkIdx >= 0) opts.onChunkDownload?.(remotePath, chunkIdx);
      if (opts.abortAtChunkIndex !== undefined && chunkIdx === opts.abortAtChunkIndex) {
        opts.abortController?.abort();
        throw new Error('simulated chunk download abort');
      }
      if (dlOpts?.signal?.aborted) throw new Error('aborted');
      const src = chunkStore.get(remotePath) ?? remoteMap.get(remotePath);
      if (!src) throw new Error(`remote file not found: ${remotePath}`);
      let out = Buffer.from(src);
      if (opts.corruptChunkIndex !== undefined && (chunkIdx === opts.corruptChunkIndex || (chunkIdx < 0 && opts.corruptChunkIndex === 0))) {
        out[out.length - 1] = (out[out.length - 1]! ^ 0xff) & 0xff;
      }
      if (opts.truncateChunkIndex !== undefined && (chunkIdx === opts.truncateChunkIndex || (chunkIdx < 0 && opts.truncateChunkIndex === 0))) {
        out = out.subarray(0, Math.max(1, out.length - 7));
      }
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, out);
    },
  } as unknown as ComputeProvider;

  return { provider, execCalls, downloadedPaths, chunkStore };
}

describe('P15 deliveryChunked: 12 MiB chunked download, remote inventory & SHA-256 verification', () => {
  it('exports exact 12 MiB constant and accurately classifies smoke artifact paths', () => {
    expect(DELIVERY_CHUNK_BYTES).toBe(12 * 1024 * 1024);
    expect(DELIVERY_STAGE_PREFIX.startsWith('.stelaxis-archive-stage-')).toBe(false);
    expect(isSmokeArtifactPath('.stelaxis_smoke_abc/output/lora.safetensors')).toBe(true);
    expect(isSmokeArtifactPath('smoke/model.safetensors')).toBe(true);
    expect(isSmokeArtifactPath('smoke_test/step_1.safetensors')).toBe(true);
    expect(isSmokeArtifactPath('lora_smoke_step1.safetensors')).toBe(true);
    expect(isSmokeArtifactPath('smoke/samples/step_1.png')).toBe(true);
    expect(isSmokeArtifactPath('lora_final.safetensors')).toBe(false);
    expect(isSmokeArtifactPath('checkpoints/step_500.safetensors')).toBe(false);
    expect(isSmokeArtifactPath('samples/step_500.png')).toBe(false);
  });

  it('collectRemoteDeliveryInventory runs real bash script excluding smoke, optimizer, temp & unchanged resume input while collecting weights + train.log + samples', async () => {
    const sandbox = makeTmpDir('bash-inv');
    const remoteRun = path.join(sandbox, 'run-1');
    const remoteOut = path.join(remoteRun, 'output');
    fs.mkdirSync(remoteOut, { recursive: true });

    const finalBuf = makeExactSafetensors(256, 0x31);
    const resumeBuf = makeExactSafetensors(256, 0x77);
    const logBuf = Buffer.from('step 500/500 loss=0.042\n', 'utf8');
    const sampleBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

    const write = (root: string, rel: string, data: Buffer) => {
      const full = path.join(root, ...rel.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, data);
      return full;
    };

    write(remoteOut, 'lora_final.safetensors', finalBuf);
    const resumeLocal = write(sandbox, 'local_resume.safetensors', resumeBuf);
    write(remoteOut, 'resume_copy.safetensors', resumeBuf); // unchanged resume input -> excluded
    write(remoteOut, '.stelaxis_smoke_p1/output/smoke_w.safetensors', makeExactSafetensors(192, 0x22));
    write(remoteOut, 'smoke_test/lora.safetensors', makeExactSafetensors(192, 0x23));
    write(remoteOut, 'lora_smoke_step1.safetensors', makeExactSafetensors(192, 0x24));
    write(remoteOut, 'optimizer.pt', Buffer.from('opt-data'));
    write(remoteOut, 'optimizer_states/opt_0.safetensors', makeExactSafetensors(192, 0x25));
    write(remoteOut, 'model.tmp.safetensors', makeExactSafetensors(192, 0x26));
    write(remoteOut, 'samples/step_500.png', sampleBuf);
    write(remoteOut, 'smoke/samples/smoke_preview.png', sampleBuf);
    write(remoteOut, 'tmp/ignore.png', sampleBuf);
    write(remoteRun, 'train.log', logBuf);

    const resumeFp = (await computeWeightFingerprint(resumeLocal))!;
    const bashExe = findBash();
    const provider = {
      exec: async (_s: ComputeSession, script: string): Promise<ExecResult> => {
        const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(bashExe, ['--noprofile', '--norc', '-c', script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
          let stdout = '', stderr = '', timedOut = false;
          child.stdout.setEncoding('utf8');
          child.stderr.setEncoding('utf8');
          child.stdout.on('data', (c: string) => { stdout += c; });
          child.stderr.on('data', (c: string) => { stderr += c; });
          const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 60_000);
          child.on('error', (err) => { clearTimeout(timer); reject(err); });
          child.on('close', (code) => { clearTimeout(timer); resolve({ status: timedOut ? null : code, stdout, stderr }); });
        });
        return { ok: res.status === 0, exitCode: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
      },
    };

    const inv = await collectRemoteDeliveryInventory({
      provider,
      session: mockSession,
      remoteOutputDir: toPosixBashPath(remoteOut),
      remoteRunDir: toPosixBashPath(remoteRun),
      resumeInputFingerprint: resumeFp,
    });

    expect(inv.ok).toBe(true);
    expect(inv.mode).toBe('inventory');
    expect(inv.weightCount).toBe(1);
    expect(inv.entries.map((e) => `${e.kind}:${e.relPath}`)).toEqual([
      'weight:lora_final.safetensors',
      'sample:samples/step_500.png',
      'log:train.log',
    ]);
    const weightEntry = inv.entries.find((e) => e.relPath === 'lora_final.safetensors')!;
    expect(weightEntry.bytes).toBe(finalBuf.length);
    expect(weightEntry.sha256).toBe(sha256Buf(finalBuf));
    const logEntry = inv.entries.find((e) => e.relPath === 'train.log')!;
    expect(logEntry.bytes).toBe(logBuf.length);
    expect(logEntry.sha256).toBe(sha256Buf(logBuf));
    expect(inv.skippedCount).toBeGreaterThanOrEqual(7);
  }, 90_000);

  it('downloads >12 MiB weight in 12 MiB chunks, reassembles & verifies SHA-256 in external staging without touching localOutputDir', async () => {
    const sandbox = makeTmpDir('chunked-ok');
    const localOutputDir = path.join(sandbox, 'outputs', 'job__run-big');
    const bigBytes = 25 * 1024 * 1024 + 320; // 3 chunks: 12 MiB + 12 MiB + 1 MiB + 320 B
    const bigWeight = makeExactSafetensors(bigBytes, 0x55);
    const trainLog = Buffer.from('step 1000/1000 loss=0.018\n', 'utf8');
    const previewPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);

    const { provider, execCalls, chunkStore } = createVirtualInventoryProvider({
      remoteOutputDir: '/content/runs/run-big/output',
      remoteRunDir: '/content/runs/run-big',
      files: {
        'big_final.safetensors': bigWeight,
        'samples/best.png': previewPng,
      },
      runDirFiles: { 'train.log': trainLog },
    });

    const progressEvents: DeliveryProgressInfo[] = [];
    const res = await downloadAndVerifyDeliveryStaging({
      provider,
      session: mockSession,
      remoteOutputDir: '/content/runs/run-big/output',
      remoteRunDir: '/content/runs/run-big',
      localOutputDir,
      runId: 'run-big',
      getFreeDiskBytes: () => 512 * 1024 * 1024,
      onProgress: (p) => progressEvents.push(p),
    });

    expect(res.ok).toBe(true);
    expect(res.deliveryVerified).toBe(true);
    expect(res.mode).toBe('inventory');
    expect(res.stagingDir).toBeTruthy();
    expect(path.basename(res.stagingDir!).startsWith(DELIVERY_STAGE_PREFIX)).toBe(true);
    expect(path.basename(res.stagingDir!).startsWith('.stelaxis-archive-stage-')).toBe(false);
    expect(path.resolve(res.stagingDir!).startsWith(path.resolve(localOutputDir) + path.sep)).toBe(false);
    expect(fs.existsSync(localOutputDir)).toBe(false); // Formal localOutputDir untouched!
    expect(fs.existsSync(path.join(res.stagingDir!, '.chunks'))).toBe(false);
    expect(chunkStore.size).toBe(0); // Remote split parts cleaned up
    expect(execCalls.some((c) => c.script.startsWith('rm -f ') && c.opts?.ignoreCancel === true)).toBe(true);

    const bigProgress = progressEvents.filter((p) => p.fileRelPath === 'big_final.safetensors');
    expect(bigProgress.map((p) => [p.chunkIndex, p.totalChunks, p.transferredBytes])).toEqual([
      [1, 3, DELIVERY_CHUNK_BYTES],
      [2, 3, 2 * DELIVERY_CHUNK_BYTES],
      [3, 3, bigBytes],
    ]);

    const stagedWeight = res.weights[0]!;
    expect(stagedWeight.relPath).toBe('big_final.safetensors');
    expect(stagedWeight.bytes).toBe(bigBytes);
    expect(stagedWeight.sha256).toBe(sha256Buf(bigWeight));
    expect((await validateSafetensorsFile(stagedWeight.stagingPath)).ok).toBe(true);
    expect(res.primaryWeight).toEqual({ file: 'big_final.safetensors', bytes: bigBytes, sha256: sha256Buf(bigWeight) });
    expect(res.files.map((f) => f.relPath).sort()).toEqual(['big_final.safetensors', 'samples/best.png', 'train.log']);
    fs.rmSync(res.stagingDir!, { recursive: true, force: true });
  }, 45_000);

  it('aborts mid-chunk on >12 MiB download, cleans up staging & remote chunks, and never touches localOutputDir', async () => {
    const sandbox = makeTmpDir('chunked-abort');
    const outputsRoot = path.join(sandbox, 'outputs');
    const localOutputDir = path.join(outputsRoot, 'job__run-abort');
    const bigWeight = makeExactSafetensors(14 * 1024 * 1024, 0x66);
    const ac = new AbortController();

    const { provider, execCalls, chunkStore } = createVirtualInventoryProvider({
      remoteOutputDir: '/content/runs/run-abort/output',
      remoteRunDir: '/content/runs/run-abort',
      files: { 'big_abort.safetensors': bigWeight },
      abortAtChunkIndex: 1,
      abortController: ac,
    });

    const res = await downloadAndVerifyDeliveryStaging({
      provider,
      session: mockSession,
      remoteOutputDir: '/content/runs/run-abort/output',
      remoteRunDir: '/content/runs/run-abort',
      localOutputDir,
      runId: 'run-abort',
      signal: ac.signal,
      getFreeDiskBytes: () => 512 * 1024 * 1024,
    });

    expect(res.ok).toBe(false);
    expect(res.deliveryVerified).toBe(false);
    expect(res.errorCode).toBe('ABORTED');
    expect(res.stagingDir).toBeUndefined();
    expect(fs.existsSync(localOutputDir)).toBe(false);
    expect(fs.existsSync(outputsRoot) ? fs.readdirSync(outputsRoot) : []).toEqual([]);
    expect(chunkStore.size).toBe(0);
    expect(execCalls.some((c) => c.script.startsWith('rm -f ') && c.opts?.ignoreCancel === true)).toBe(true);
  }, 30_000);

  it('fails closed on SHA-256 mismatch, size mismatch, missing file, and corrupt weights (safetensors & PyTorch ZIP) with full staging cleanup', async () => {
    const sandbox = makeTmpDir('faults');
    const outputsRoot = path.join(sandbox, 'outputs');

    // 1. SHA-256 mismatch on >12 MiB chunk 2
    const bigWeight = makeExactSafetensors(13 * 1024 * 1024, 0x33);
    const hashHarness = createVirtualInventoryProvider({
      remoteOutputDir: '/content/r-hash/output',
      files: { 'model.safetensors': bigWeight },
      corruptChunkIndex: 1,
    });
    const hashRes = await downloadAndVerifyDeliveryStaging({
      provider: hashHarness.provider,
      session: mockSession,
      remoteOutputDir: '/content/r-hash/output',
      localOutputDir: path.join(outputsRoot, 'job__r-hash'),
      runId: 'r-hash',
      getFreeDiskBytes: () => 512 * 1024 * 1024,
    });
    expect(hashRes).toMatchObject({ ok: false, deliveryVerified: false, errorCode: 'HASH_MISMATCH' });

    // 2. Truncated chunk -> SIZE_MISMATCH
    const sizeHarness = createVirtualInventoryProvider({
      remoteOutputDir: '/content/r-size/output',
      files: { 'model.safetensors': bigWeight },
      truncateChunkIndex: 1,
    });
    const sizeRes = await downloadAndVerifyDeliveryStaging({
      provider: sizeHarness.provider,
      session: mockSession,
      remoteOutputDir: '/content/r-size/output',
      localOutputDir: path.join(outputsRoot, 'job__r-size'),
      runId: 'r-size',
      getFreeDiskBytes: () => 512 * 1024 * 1024,
    });
    expect(sizeRes).toMatchObject({ ok: false, deliveryVerified: false, errorCode: 'SIZE_MISMATCH' });

    // 3. Missing downloaded file -> DOWNLOAD_FAILED
    const missHarness = createVirtualInventoryProvider({
      remoteOutputDir: '/content/r-miss/output',
      files: { 'small.safetensors': makeExactSafetensors(256, 0x12) },
      omitDownloadRelPath: 'small.safetensors',
    });
    const missRes = await downloadAndVerifyDeliveryStaging({
      provider: missHarness.provider,
      session: mockSession,
      remoteOutputDir: '/content/r-miss/output',
      localOutputDir: path.join(outputsRoot, 'job__r-miss'),
      runId: 'r-miss',
      getFreeDiskBytes: () => 512 * 1024 * 1024,
    });
    expect(missRes).toMatchObject({ ok: false, deliveryVerified: false, errorCode: 'DOWNLOAD_FAILED' });

    // 4. Corrupt safetensors (SHA matches remote bytes, but header/data truncated!) -> CORRUPT_WEIGHT
    const corruptStHarness = createVirtualInventoryProvider({
      remoteOutputDir: '/content/r-corrupt-st/output',
      files: { 'broken.safetensors': makeTruncatedSafetensors(512, 32) },
    });
    const corruptStRes = await downloadAndVerifyDeliveryStaging({
      provider: corruptStHarness.provider,
      session: mockSession,
      remoteOutputDir: '/content/r-corrupt-st/output',
      localOutputDir: path.join(outputsRoot, 'job__r-corrupt-st'),
      runId: 'r-corrupt-st',
      getFreeDiskBytes: () => 512 * 1024 * 1024,
    });
    expect(corruptStRes).toMatchObject({ ok: false, deliveryVerified: false, errorCode: 'CORRUPT_WEIGHT' });

    // 5. Corrupt PyTorch ZIP .pt -> CORRUPT_WEIGHT; pure-optimizer PyTorch ZIP .pt -> rejected
    const truncZip = makeStoredZip([{ name: 'archive/data.pkl', data: Buffer.from('lora_down.weight') }]).subarray(0, 40);
    const optZip = makeStoredZip([{ name: 'archive/data.pkl', data: Buffer.from('param_groups exp_avg exp_avg_sq') }]);
    for (const [tag, buf, expectedCode] of [
      ['r-corrupt-zip', truncZip, 'CORRUPT_WEIGHT'],
      ['r-opt-zip', optZip, 'DOWNLOAD_FAILED'],
    ] as const) {
      const h = createVirtualInventoryProvider({ remoteOutputDir: `/content/${tag}/output`, files: { 'model.pt': buf } });
      const r = await downloadAndVerifyDeliveryStaging({
        provider: h.provider,
        session: mockSession,
        remoteOutputDir: `/content/${tag}/output`,
        localOutputDir: path.join(outputsRoot, `job__${tag}`),
        runId: tag,
        getFreeDiskBytes: () => 512 * 1024 * 1024,
      });
      expect(r, tag).toMatchObject({ ok: false, deliveryVerified: false, errorCode: expectedCode });
    }

    // Zero leaked staging dirs and zero formal output dirs created
    expect(fs.existsSync(outputsRoot) ? fs.readdirSync(outputsRoot) : []).toEqual([]);
  }, 45_000);

  it('blocks with LOW_DISK_SPACE before writing any staging directory or bytes', async () => {
    const sandbox = makeTmpDir('low-disk');
    const outputsRoot = path.join(sandbox, 'outputs');
    const localOutputDir = path.join(outputsRoot, 'job__low-disk');
    const weight = makeExactSafetensors(256, 0x44);

    const { provider, downloadedPaths } = createVirtualInventoryProvider({
      remoteOutputDir: '/content/r-low/output',
      files: { 'final.safetensors': weight },
    });

    const res = await downloadAndVerifyDeliveryStaging({
      provider,
      session: mockSession,
      remoteOutputDir: '/content/r-low/output',
      localOutputDir,
      runId: 'low-disk',
      getFreeDiskBytes: () => 1024, // far below required headroom
    });

    expect(res).toMatchObject({ ok: false, deliveryVerified: false, errorCode: 'LOW_DISK_SPACE' });
    expect(res.stagingDir).toBeUndefined();
    expect(downloadedPaths).toEqual([]);
    expect(fs.existsSync(outputsRoot)).toBe(false);
    expect(fs.existsSync(localOutputDir)).toBe(false);
  });

  it('supports legacy downloadAndExtractDir fallback without calling exec when downloadFile is absent, filtering smoke/resume/corrupt strictly and preserving P02 non-strict stub', async () => {
    const sandbox = makeTmpDir('legacy');
    const outputsRoot = path.join(sandbox, 'outputs');
    const localOutputDir = path.join(outputsRoot, 'job__legacy');

    const goodBuf = makeExactSafetensors(256, 0x61);
    const resumeBuf = makeExactSafetensors(256, 0x62);
    const resumePath = path.join(sandbox, 'resume.safetensors');
    fs.writeFileSync(resumePath, resumeBuf);
    const resumeFp = (await computeWeightFingerprint(resumePath))!;

    const execSpy = vi.fn(async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }));
    const legacyProvider = {
      id: 'mock.legacy',
      displayName: 'Legacy Provider Without downloadFile',
      exec: execSpy,
      downloadAndExtractDir: async (_s: ComputeSession, _rem: string, dst: string) => {
        fs.mkdirSync(path.join(dst, 'smoke_test'), { recursive: true });
        fs.mkdirSync(path.join(dst, 'samples'), { recursive: true });
        fs.writeFileSync(path.join(dst, 'lora_final.safetensors'), goodBuf);
        fs.writeFileSync(path.join(dst, 'smoke_test', 'smoke_lora.safetensors'), makeExactSafetensors(256, 0x63));
        fs.writeFileSync(path.join(dst, 'resume_same.safetensors'), resumeBuf);
        fs.writeFileSync(path.join(dst, 'corrupt.safetensors'), makeTruncatedSafetensors(512, 20));
        fs.writeFileSync(path.join(dst, 'optimizer.pt'), Buffer.from('opt'));
        fs.writeFileSync(path.join(dst, 'train.log'), 'step 100/100\n');
        fs.writeFileSync(path.join(dst, 'samples', 'step_100.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
        return { fileCount: 7, downloadedBytes: 4096 };
      },
    } as unknown as ComputeProvider;

    const res = await downloadAndVerifyDeliveryStaging({
      provider: legacyProvider,
      session: mockSession,
      remoteOutputDir: '/mock/out',
      localOutputDir,
      runId: 'legacy',
      resumeInputFingerprint: resumeFp,
      getFreeDiskBytes: () => 512 * 1024 * 1024,
    });

    expect(execSpy).not.toHaveBeenCalled(); // Crucial for runRecoverCase compatibility!
    expect(res.ok).toBe(true);
    expect(res.deliveryVerified).toBe(true);
    expect(res.mode).toBe('legacy_fallback');
    expect(res.loraFiles).toEqual(['lora_final.safetensors']);
    expect(res.files.map((f) => f.relPath).sort()).toEqual(['lora_final.safetensors', 'samples/step_100.png', 'train.log']);
    expect(res.skippedCorruptCount).toBe(1);
    expect(fs.existsSync(path.join(res.stagingDir!, 'smoke_test'))).toBe(false);
    expect(fs.existsSync(path.join(res.stagingDir!, 'resume_same.safetensors'))).toBe(false);
    expect(fs.existsSync(path.join(res.stagingDir!, 'corrupt.safetensors'))).toBe(false);
    expect(fs.existsSync(localOutputDir)).toBe(false);
    fs.rmSync(res.stagingDir!, { recursive: true, force: true });

    // Smoke-only + unchanged-resume-only -> fails closed with NO_VALID_WEIGHTS and zero staging leak
    const badLegacy = {
      id: 'mock.legacy.bad',
      displayName: 'Smoke Only Legacy',
      downloadAndExtractDir: async (_s: ComputeSession, _rem: string, dst: string) => {
        fs.mkdirSync(path.join(dst, 'smoke'), { recursive: true });
        fs.writeFileSync(path.join(dst, 'smoke', 'only_smoke.safetensors'), makeExactSafetensors(256, 0x64));
        fs.writeFileSync(path.join(dst, 'resume_only.safetensors'), resumeBuf);
        return { fileCount: 2, downloadedBytes: 512 };
      },
    } as unknown as ComputeProvider;
    const badRes = await downloadAndVerifyDeliveryStaging({
      provider: badLegacy,
      session: mockSession,
      remoteOutputDir: '/mock/out',
      localOutputDir: path.join(outputsRoot, 'job__legacy-bad'),
      runId: 'legacy-bad',
      resumeInputFingerprint: resumeFp,
      getFreeDiskBytes: () => 512 * 1024 * 1024,
    });
    expect(badRes).toMatchObject({ ok: false, deliveryVerified: false, errorCode: 'NO_VALID_WEIGHTS' });
    expect(fs.readdirSync(outputsRoot)).toEqual([]);

    // P02 non-strict stub (downloadAndExtractDir writes 0 files but reports fileCount > 0)
    const stubLegacy = {
      id: 'mock.legacy.stub',
      displayName: 'P02 Stub',
      downloadAndExtractDir: async () => ({ fileCount: 2, downloadedBytes: 4096 }),
    } as unknown as ComputeProvider;
    const stubRes = await downloadAndVerifyDeliveryStaging({
      provider: stubLegacy,
      session: mockSession,
      remoteOutputDir: '/mock/out',
      localOutputDir: path.join(outputsRoot, 'job__p02-stub'),
      runId: 'p02-stub',
      requireVerifiedWeights: false,
      getFreeDiskBytes: () => 512 * 1024 * 1024,
    });
    expect(stubRes).toMatchObject({ ok: true, deliveryVerified: true, mode: 'legacy_fallback' });
    if (stubRes.stagingDir) fs.rmSync(stubRes.stagingDir, { recursive: true, force: true });
  }, 30_000);

  it('enforces graceful-stop filterVerifiedWeights, excludeWeightFingerprints, and fail-closed on truncated or errored inventory', async () => {
    const sandbox = makeTmpDir('filters');
    const outputsRoot = path.join(sandbox, 'outputs');
    const oldWeight = makeExactSafetensors(256, 0x71);
    const newWeight = makeExactSafetensors(256, 0x72);

    // 1. filterVerifiedWeights prunes older step weight and keeps only current-step weight
    const h1 = createVirtualInventoryProvider({
      remoteOutputDir: '/content/r-filt/output',
      files: { 'model_step_100.safetensors': oldWeight, 'model_step_300.safetensors': newWeight },
    });
    const res1 = await downloadAndVerifyDeliveryStaging({
      provider: h1.provider,
      session: mockSession,
      remoteOutputDir: '/content/r-filt/output',
      localOutputDir: path.join(outputsRoot, 'job__r-filt'),
      runId: 'r-filt',
      getFreeDiskBytes: () => 512 * 1024 * 1024,
      filterVerifiedWeights: (cands) => cands.filter((c) => c.includes('300')),
    });
    expect(res1.ok).toBe(true);
    expect(res1.loraFiles).toEqual(['model_step_300.safetensors']);
    expect(fs.existsSync(path.join(res1.stagingDir!, 'model_step_100.safetensors'))).toBe(false);
    fs.rmSync(res1.stagingDir!, { recursive: true, force: true });

    // 2. filterVerifiedWeights rejects all -> NO_VALID_WEIGHTS + staging cleaned
    const res2 = await downloadAndVerifyDeliveryStaging({
      provider: h1.provider,
      session: mockSession,
      remoteOutputDir: '/content/r-filt/output',
      localOutputDir: path.join(outputsRoot, 'job__r-filt-empty'),
      runId: 'r-filt-empty',
      getFreeDiskBytes: () => 512 * 1024 * 1024,
      filterVerifiedWeights: () => [],
    });
    expect(res2).toMatchObject({ ok: false, deliveryVerified: false, errorCode: 'NO_VALID_WEIGHTS' });

    // 3. excludeWeightFingerprints rejects identical stale weight -> NO_VALID_WEIGHTS
    const h3 = createVirtualInventoryProvider({
      remoteOutputDir: '/content/r-stale/output',
      files: { 'model_300.safetensors': oldWeight },
    });
    const res3 = await downloadAndVerifyDeliveryStaging({
      provider: h3.provider,
      session: mockSession,
      remoteOutputDir: '/content/r-stale/output',
      localOutputDir: path.join(outputsRoot, 'job__r-stale'),
      runId: 'r-stale',
      getFreeDiskBytes: () => 512 * 1024 * 1024,
      excludeWeightFingerprints: [{ relPath: 'model_300.safetensors', size: oldWeight.length, sha256: sha256Buf(oldWeight) }],
    });
    expect(res3).toMatchObject({ ok: false, deliveryVerified: false, errorCode: 'NO_VALID_WEIGHTS' });

    // 4. Truncated inventory (missing END) or ERROR marker -> INVENTORY_FAILED, 0 staging written
    for (const [tag, raw] of [
      ['r-trunc-inv', `STELAXIS_DELIVERY_INVENTORY:BEGIN\nSTELAXIS_DELIVERY_INVENTORY:FILE:weight:${oldWeight.length}:${sha256Buf(oldWeight)}:a.safetensors\n`],
      ['r-err-inv', 'STELAXIS_DELIVERY_INVENTORY:BEGIN\nSTELAXIS_DELIVERY_INVENTORY:ERROR:disk read error\n'],
    ] as const) {
      const hBad = createVirtualInventoryProvider({ remoteOutputDir: `/content/${tag}/output`, files: {}, rawInventoryStdout: raw });
      const rBad = await downloadAndVerifyDeliveryStaging({
        provider: hBad.provider,
        session: mockSession,
        remoteOutputDir: `/content/${tag}/output`,
        localOutputDir: path.join(outputsRoot, `job__${tag}`),
        runId: tag,
        getFreeDiskBytes: () => 512 * 1024 * 1024,
      });
      expect(rBad, tag).toMatchObject({ ok: false, deliveryVerified: false, errorCode: 'INVENTORY_FAILED' });
    }
    expect(fs.existsSync(outputsRoot) ? fs.readdirSync(outputsRoot) : []).toEqual([]);
  }, 30_000);
});
