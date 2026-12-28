import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { decodeZipEntryName, scanDatasetStats, validateArchiveEntryPath } from './utils.js';

export const MAX_ARCHIVE_FILES = 20_000;
export const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

function runTar(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('tar', args, { timeout: 180_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout || '', stderr: stderr || (err?.message ?? '') });
    });
  });
}

export async function extractTarArchiveSafely(buf: Buffer, filename: string, dst: string): Promise<number> {
  const tmpFile = path.join(
    os.tmpdir(),
    `stelaxis-ds-${Date.now()}-${Math.random().toString(36).slice(2, 6)}${path.extname(filename) || '.tar'}`,
  );
  fs.writeFileSync(tmpFile, buf);
  try {
    const verboseRes = await runTar(['-tvf', tmpFile]);
    if (!verboseRes.ok) throw new Error(`读取 tar 压缩包元数据失败：${verboseRes.stderr}`);
    const vLines = verboseRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (vLines.length > MAX_ARCHIVE_FILES) {
      throw new Error(`压缩包条目数超出上限（${MAX_ARCHIVE_FILES}）`);
    }
    let declaredBytes = 0;
    for (const line of vLines) {
      const entryType = line[0];
      if (entryType !== '-' && entryType !== 'd') {
        throw new Error(`压缩包包含不安全的符号链接/硬链接或特殊设备条目，已拦截：${line.slice(0, 120)}`);
      }
      const cols = line.split(/\s+/);
      // bsdtar: mode links owner group size ... ; GNU tar: mode owner/group size ...
      const sizeStr = /^\d+$/.test(cols[1] || '') ? cols[4] : cols[2];
      const sz = Number(sizeStr);
      if (Number.isFinite(sz) && sz > 0) {
        declaredBytes += sz;
        if (declaredBytes > MAX_ARCHIVE_BYTES) {
          throw new Error('压缩包声明解压体积超过 2 GiB 安全限制');
        }
      }
    }

    const listRes = await runTar(['-tf', tmpFile]);
    if (!listRes.ok) throw new Error(`读取 tar 压缩包失败：${listRes.stderr}`);
    const entries = listRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (entries.length > MAX_ARCHIVE_FILES) {
      throw new Error(`压缩包条目数超出上限（${MAX_ARCHIVE_FILES}）`);
    }
    for (const entry of entries) {
      validateArchiveEntryPath(dst, entry);
    }
    const extRes = await runTar(['-xf', tmpFile, '-C', dst]);
    if (!extRes.ok) throw new Error(`解压 tar 压缩包失败：${extRes.stderr}`);
    const stats = scanDatasetStats(dst);
    if (stats.totalBytes > MAX_ARCHIVE_BYTES) {
      throw new Error('压缩包解压体积超过 2 GiB 安全限制');
    }
    return stats.fileCount;
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

export function extractZipArchiveSafely(buf: Buffer, dst: string): number {
  const zip = new AdmZip(buf);
  const entries = zip.getEntries();
  if (entries.length > MAX_ARCHIVE_FILES) {
    throw new Error(`压缩包条目数超出上限（${MAX_ARCHIVE_FILES}）`);
  }
  let totalBytes = 0;
  let extracted = 0;
  for (const entry of entries) {
    const unixMode = (entry.header.attr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(`ZIP 压缩包包含符号链接条目，已拦截：${entry.entryName}`);
    }
    const isUtf8 = (entry.header.flags & 0x800) !== 0;
    const entryName = decodeZipEntryName(entry.rawEntryName, isUtf8);
    const target = validateArchiveEntryPath(dst, entryName);
    if (!target) continue;
    if (entry.isDirectory) {
      fs.mkdirSync(target, { recursive: true });
    } else {
      const declaredSize = Number(entry.header.size);
      if (Number.isFinite(declaredSize) && totalBytes + declaredSize > MAX_ARCHIVE_BYTES) {
        throw new Error('压缩包解压体积超过 2 GiB 安全限制');
      }
      const data = entry.getData();
      totalBytes += data.length;
      if (totalBytes > MAX_ARCHIVE_BYTES) {
        throw new Error('压缩包解压体积超过 2 GiB 安全限制');
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
      extracted++;
    }
  }
  return extracted;
}
