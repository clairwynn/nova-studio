import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { safeDeleteDatasetDir, sanitizeDatasetName, validateArchiveEntryPath } from '../src/utils.js';

const tmpDirs: string[] = [];
function makeTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-ds-test-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('dataset-studio safety & NTFS junction invariants', () => {
  it('blocks Zip-Slip, absolute paths, and Windows reserved device names', () => {
    const dest = makeTmp();
    expect(() => validateArchiveEntryPath(dest, '../evil.txt')).toThrow(/越权上级目录/);
    expect(() => validateArchiveEntryPath(dest, '/etc/passwd')).toThrow(/绝对路径/);
    expect(() => validateArchiveEntryPath(dest, 'C:\\Windows\\win.ini')).toThrow(/绝对路径/);
    expect(() => validateArchiveEntryPath(dest, 'sub/CON.txt')).toThrow(/保留文件名/);
    expect(() => validateArchiveEntryPath(dest, 'NUL')).toThrow(/保留文件名/);

    const ok = validateArchiveEntryPath(dest, '角色A/001.png');
    expect(ok).toBe(path.resolve(dest, '角色A', '001.png'));
  });

  it('rejects reserved names in sanitizeDatasetName', () => {
    expect(sanitizeDatasetName('CON')).toBe('');
    expect(sanitizeDatasetName('..')).toBe('');
    expect(sanitizeDatasetName('Anima 风格_v1')).toBe('Anima_风格_v1');
  });

  it('unlinks junction without deleting files inside original source folder', () => {
    const root = makeTmp();
    const src = path.join(root, 'source-photos');
    fs.mkdirSync(src, { recursive: true });
    const marker = path.join(src, 'keep-me.txt');
    fs.writeFileSync(marker, 'precious-data');

    const link = path.join(root, 'linked-dataset');
    fs.symlinkSync(src, link, process.platform === 'win32' ? 'junction' : 'dir');

    const action = safeDeleteDatasetDir(link);
    expect(action).toBe('unlinked');
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.readFileSync(marker, 'utf8')).toBe('precious-data');
  });
});
