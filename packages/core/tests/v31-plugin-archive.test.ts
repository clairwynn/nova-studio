import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { expect, it } from 'vitest';
import { stagePluginZipFile } from '../src/plugins/pluginInstaller.js';

it('streams a complete plugin from disk and discards an invalid archive', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stelaxis-archive-test-'));
  try {
    const file = path.join(root, 'archive.part');
    const archive = new AdmZip();
    archive.addFile('plugin/stelaxis.plugin.json', Buffer.from(JSON.stringify({
      id: 'offline.fixture', name: 'Archive fixture', version: '1.0.0', apiVersion: '3', category: 'utility',
      entry: { server: 'server.mjs' }, contributes: { group: 'system' }, permissions: [],
    })));
    const data = Buffer.from('export default { activate() {} };\n'.repeat(1000));
    archive.addFile('plugin/server.mjs', data);
    const compressed = archive.toBuffer();
    await fs.writeFile(file, compressed);
    const staged = await stagePluginZipFile(file, root, new Set());
    expect(await fs.readFile(path.join(staged.stagedDir, 'server.mjs'))).toEqual(data);
    await staged.dispose();
    expect(await fs.readdir(root)).toEqual(['archive.part']);

    await fs.writeFile(file, compressed.subarray(0, compressed.length - 1));
    await expect(stagePluginZipFile(file, root, new Set())).rejects.toThrow(/压缩包/);
    expect(await fs.readdir(root)).toEqual(['archive.part']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
