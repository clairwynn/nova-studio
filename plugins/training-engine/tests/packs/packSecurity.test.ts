import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parsePackManifest } from '../../src/packs/manifest.js';
import { PackError, MAX_PACK_BYTES, PortablePaths, isSafeRelative } from '../../src/packs/packSecurity.js';
import { readPackZip } from '../../src/packs/packZip.js';
import { contents, fixture, manifest, zipFixture } from './fixtures.js';

describe('strict pack source validation', () => {
  it('rejects malformed, conflicting, untrusted and out-of-scope metadata', () => {
    const meta = manifest();
    for (const patch of [
      { id: './../other' }, { id: 'CON' }, { id: 'nul.txt' }, { id: 'moss_image.' },
      { version: 'vlatest' }, { defaultHardware: 'unlisted' }, { dominantResolution: 0 },
      { family: '../outside' }, { modality: 'audio' }, { assets: [] },
      { isBuiltin: true }, { entryModule: '../unsafe.py' }, { approved: true },
      { vram: { ...meta.vram, targetVramGb: 1 } }, { defaults: { token: 'not-a-secret' } },
      { assets: [{ ...meta.assets[0], filename: '../file' }] },
      { assets: [{ ...meta.assets[0], sourceType: 'direct_url', repoOrUrl: 'http://example.invalid/repo' }] },
      { assets: [{ ...meta.assets[0], sourceType: 'local_path', repoOrUrl: 'C:/private-file' }] },
    ]) expect(() => parsePackManifest({ ...meta, ...patch })).toThrow(PackError);
    const json = JSON.stringify(meta);
    expect(() => parsePackManifest('{"id":"different",' + json.slice(1))).toThrow(PackError);
    expect(() => parsePackManifest('{"__proto__":{},' + json.slice(1))).toThrow(PackError);
    expect(parsePackManifest(json)).toMatchObject(meta);
    expect(parsePackManifest({...meta,family:'outside_video',modality:'video'})).toMatchObject({
      family:'outside_video',modality:'video',assets:[{required:true}],
    });
    expect(()=>parsePackManifest({...meta,optionsSchema:{type:'object',properties:{rank:{type:'integer',minimum:1,default:0}}}}))
      .toThrow(PackError);
  });

  it('does not invoke a Git adapter on unverified URLs or unsafe refs', async () => {
    const readArchive = vi.fn();
    const env = fixture({ readArchive, latestRef: vi.fn() });
    try {
      for (const value of [
        'http://github.com/demo/repo', 'ssh://git@example.invalid/demo/repo', 'file:///demo/repo',
        'https://someone@github.com/demo/repo', 'https://localhost/demo/repo',
        'https://127.0.0.1/demo/repo', 'https://[::1]/demo/repo',
        'https://github.com/demo/repo?token=x', 'https://github.com/demo/../repo',
      ]) await expect(env.store.importModelPack({ kind: 'git', pathOrUrl: value })).rejects.toBeInstanceOf(PackError);
      for (const ref of ['--config', '../outside', 'head\nnext', 'a:b', '.hidden']) {
        await expect(env.store.importModelPack({ kind: 'git', pathOrUrl: 'https://github.com/demo/pack', ref })).rejects.toBeInstanceOf(PackError);
      }
      expect(readArchive).not.toHaveBeenCalled();
    } finally { env.dispose(); }
  });

  it('blocks aliases, parent paths, drive-relative paths, reserved names, ADS and duplicate entries', () => {
    for (const file of [
      '../adapter.py', 'a/../../adapter.py', '/root', 'C:local', '\\\\server\\secret',
      'a:b', 'x\\name.py', 'empty//item', 'CON.txt', 'dir/NUL', 'a/COM1.py', 'nested/file.py.',
      'AUX ', 'x/%2e%2e/config.py', '.stelaxis-source.json', 'x/.. /config.py',
    ]) expect(isSafeRelative(file), file).toBe(false);
    const paths = new PortablePaths();
    paths.add('A/model.py', false, 1);
    expect(() => paths.add('a/other.py', false, 2)).toThrow(PackError);
    expect(() => paths.add('A/model.py', false, 1)).toThrow(PackError);
    expect(() => paths.add('A/model.py/nested.txt', false, 1)).toThrow(PackError);
  });

  it('rejects linked files and directories, code binaries, plaintext credentials, and missing files without publishing', async () => {
    const env = fixture();
    try {
      const { sourceDir, store, source, events, root } = env;
      const outside = path.join(root, 'outside');
      fs.mkdirSync(outside);
      const link = path.join(sourceDir, 'extra');
      fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
      await expect(store.importModelPack(source)).rejects.toMatchObject({ code: 'PACK_PATH_INVALID' });
      fs.unlinkSync(link);
      const extraFile = path.join(outside, 'helper.py');
      fs.writeFileSync(extraFile, '# not in the pack');
      const hardlink = path.join(sourceDir, 'helper.py');
      fs.linkSync(extraFile, hardlink);
      await expect(store.importModelPack(source)).rejects.toMatchObject({ code: 'PACK_PATH_INVALID' });
      fs.unlinkSync(hardlink);
      const exe = path.join(sourceDir, 'other.exe');
      fs.writeFileSync(exe, 'not a real executable');
      await expect(store.importModelPack(source)).rejects.toMatchObject({ code: 'PACK_FILE_TYPE' });
      fs.unlinkSync(exe);
      fs.writeFileSync(hardlink, '# hf_' + 'x'.repeat(20));
      await expect(store.importModelPack(source)).rejects.toMatchObject({ code: 'PACK_CONTENT_INVALID' });
      fs.unlinkSync(hardlink);
      fs.unlinkSync(path.join(sourceDir, 'README.md'));
      await expect(store.importModelPack(source)).rejects.toMatchObject({ code: 'PACK_INCOMPLETE' });
      expect(events.emit).not.toHaveBeenCalled();
      expect(fs.readFileSync(extraFile, 'utf8')).toBe('# not in the pack');
    } finally { env.dispose(); }
  });

  it('enforces both archive and uncompressed size limits before reading oversized files', async () => {
    const env = fixture();
    try {
      const file = path.join(env.sourceDir, 'too-large.zip');
      fs.writeFileSync(file, '');
      fs.truncateSync(file, MAX_PACK_BYTES + 1);
      await expect(env.store.importModelPack({ kind: 'zip', pathOrUrl: file })).rejects.toMatchObject({ code: 'PACK_SIZE_LIMIT' });
      await expect(env.store.importModelPack(env.source)).rejects.toMatchObject({ code: 'PACK_SIZE_LIMIT' });
      const paths = new PortablePaths();
      paths.add('one.txt', false, MAX_PACK_BYTES);
      expect(() => paths.add('two.txt', false, 1)).toThrow(PackError);
    } finally { env.dispose(); }
  });

  it('checks local and central ZIP names, symbolic links, integrity, zip bombs, and a single root before extraction', async () => {
    const regular = zipFixture();
    const ok = await readPackZip(regular);
    expect(ok.has('pack.json')).toBe(true);
    const damaged = Buffer.from(regular);
    damaged.write('other', 30, 'utf8');
    await expect(readPackZip(damaged)).rejects.toBeInstanceOf(PackError);
    const symbolic = Buffer.from(regular);
    const center = symbolic.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
    expect(center).toBeGreaterThan(0);
    symbolic.writeUInt32LE(0o120777 * 65536, center + 38);
    await expect(readPackZip(symbolic)).rejects.toBeInstanceOf(PackError);
    const corrupt = Buffer.from(regular);
    const payload = 30 + corrupt.readUInt16LE(26) + corrupt.readUInt16LE(28);
    corrupt[payload] = corrupt[payload]! ^ 1;
    await expect(readPackZip(corrupt)).rejects.toBeInstanceOf(PackError);
    const duplicate = contents();
    duplicate.set('ADAPTER.py', Buffer.from('# alias'));
    await expect(readPackZip(zipFixture(duplicate))).rejects.toBeInstanceOf(PackError);
    const multi = contents();
    multi.set('unrelated/pack.json', Buffer.from('{}'));
    await expect(readPackZip(zipFixture(multi))).rejects.toBeInstanceOf(PackError);
    const dir = contents();
    dir.set('lib/a.py', Buffer.from('a'));
    const traversal = zipFixture(dir);
    const pattern = Buffer.from('lib/a.py');
    for (let i = traversal.indexOf(pattern); i >= 0; i = traversal.indexOf(pattern, i + 8)) {
      traversal.write('../xx.py', i, 'utf8');
    }
    await expect(readPackZip(traversal)).rejects.toBeInstanceOf(PackError);
    const bloated = contents();
    bloated.set('lib/large.py', Buffer.from('# ' + 'a'.repeat(16384)));
    const bomb = Buffer.from(zipFixture(bloated));
    const entryName = Buffer.from('lib/large.py');
    const localHeader = bomb.indexOf(entryName) - 30;
    const centralHeader = bomb.lastIndexOf(entryName) - 46;
    bomb.writeUInt32LE(16, localHeader + 22);
    bomb.writeUInt32LE(16, centralHeader + 24);
    await expect(readPackZip(bomb)).rejects.toMatchObject({ code: 'PACK_SIZE_LIMIT' });
  });
});
