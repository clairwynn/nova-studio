import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as core from '../../../packages/core/dist/index.js';
import { archiveName } from '../../../scripts/lib/plugin-contract-files.mjs';
import { inspectInput, packDirectory, packGroup } from '../../../scripts/lib/plugin-package.mjs';
import { verifyLifecycle } from '../../../scripts/lib/plugin-tool-cli.mjs';

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url));
const AdmZip = require('adm-zip');
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'p19-tools-test-'));
});

afterEach(() => {
  const parent = fs.realpathSync(os.tmpdir());
  if (path.dirname(fs.realpathSync(root)) !== parent || !path.basename(root).startsWith('p19-tools-test-')) {
    throw new Error('Test directory is outside its isolated root');
  }
  fs.rmSync(root, { recursive: true });
});

function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const cleanServer = `
export default {
  activate(ctx) {
    ctx.registerRoute({ method: 'GET', path: '/status', handler: () => ({ body: { ok: true } }) });
    ctx.events.on('settings.changed', () => {});
  },
};
`;

function fixture(id: string, group = 'system', options: {
  server?: string;
  version?: string;
  apiVersion?: string;
  entry?: Record<string, string>;
  settings?: Record<string, unknown>[];
} = {}) {
  const dir = path.join(root, id);
  write(path.join(dir, 'stelaxis.plugin.json'), JSON.stringify({
    id, name: id, version: options.version ?? '1.0.0', apiVersion: options.apiVersion ?? '2', category: 'utility',
    entry: options.entry ?? { server: './dist/server.mjs' }, contributes: { group, settings: options.settings ?? [] },
  }));
  write(path.join(dir, 'dist', 'server.mjs'), options.server ?? cleanServer);
  return dir;
}

describe('P19 plugin toolchain release and runtime contracts', () => {
  it('releases a v3 plugin’s PATCH route, resource references, session lock and new capabilities', () => {
    const dir = fixture('ext.v3-contract', 'system', {
      apiVersion: '3',
      server: `
      export default {
        activate(ctx) {
          if (ctx.manifest.apiVersion !== '3') throw new Error('unexpected apiVersion');
          ctx.registerRoute({ method: 'PATCH', path: '/update', handler: () => ({ body: { ok: true } }) });
          ctx.registry.registerResourceRefProvider(() => [{ resourceType: 'dataset', resourceId: 'ds', refLabel: 'job' }]);
          ctx.registry.registerDatasetCollectorProvider({ id: 'test.collector' });
          ctx.registry.registerDatasetTaggerProvider({ id: 'test.tagger' });
          ctx.registry.registerComfyWorkload({ id: 'test.comfy' });
          ctx.registerRoute({ method: 'GET', path: '/status', handler() {
            const lock = ctx.runs.acquireSessionLock('test.session', 'test-run', 'test session');
            if (!lock || ctx.runs.getSessionLockOwner('test.session')?.ownerRunId !== 'test-run') throw new Error('lock failed');
            return { body: { ok: true } };
          } });
        },
      };`,
    });
    const file = path.join(root, 'v3.zip');
    fs.writeFileSync(file, packDirectory(dir).buffer);
    const { packs } = inspectInput(file, core);
    expect(verifyLifecycle(packs[0], 'none')).toMatchObject({ routes: 2, registrations: 5, retainedResources: 0 });
  });

  it('keeps only public runtime files and executes installed routes and disposables', () => {
    const dir = fixture('ext.tools-probe', 'system', {
      entry: { server: './dist/server.mjs', client: './dist/client.mjs' },
    });
    write(path.join(dir, 'dist', 'client.mjs'), 'export default { Page() { return globalThis.__STELAXIS_HOST__.React.createElement("main"); } };');
    write(path.join(dir, 'dist', 'server.mjs.map'), 'map payload');
    write(path.join(dir, 'dist', 'debug.log'), 'diagnostic payload');
    write(path.join(dir, 'dist', 'runtime-debug.mjs'), 'private scratch marker');
    write(path.join(dir, 'node_modules', 'dependency', 'index.js'), 'dependency payload');
    write(path.join(dir, '.env'), 'LOCAL_TEST_CREDENTIAL=fixture-only');
    const { buffer, files } = packDirectory(dir);
    expect(files).toEqual(['dist/client.mjs', 'dist/server.mjs', 'stelaxis.plugin.json']);
    const zipFile = path.join(root, 'release.zip');
    fs.writeFileSync(zipFile, buffer);
    const product = inspectInput(zipFile, core);
    expect(product.kind).toBe('zip');
    expect(new AdmZip(buffer).getEntries().map((entry: { entryName: string }) => entry.entryName).sort()).toEqual(files);
    expect(verifyLifecycle(product.packs[0], 'none')).toEqual({
      officialActive: 0, serverExecuted: true, clientExecuted: true,
      routes: 1, registrations: 1, retainedResources: 0,
    });
  });

  it('rejects unregistered timers which survive real host shutdown', () => {
    const dir = fixture('ext.timer-probe', 'system', {
      server: cleanServer.replace('ctx.events.on', 'setInterval(() => {}, 2_000);\n    ctx.events.on'),
    });
    const product = inspectInput(dir, core);
    expect(() => verifyLifecycle(product.packs[0], 'none')).toThrow(/计时器|未释放/);
  });

  it('creates an inspectable collection of matching groups without mixing install layouts', () => {
    fixture('ext.system-first');
    fixture('ext.system-second');
    fixture('ext.storage-only', 'storage');
    const { buffer, files, ids } = packGroup(root, 'system', core);
    expect(ids).toEqual(['ext.system-first', 'ext.system-second']);
    expect(files).toEqual(['plugins/ext.system-first.zip', 'plugins/ext.system-second.zip', 'stelaxis.collection.json']);
    const zipFile = path.join(root, 'collection.zip');
    fs.writeFileSync(zipFile, buffer);
    const contents = inspectInput(zipFile, core);
    expect(contents.kind).toBe('collection');
    expect(contents.packs.map((pack: { manifest: { id: string } }) => pack.manifest.id)).toEqual(ids);
  });

  it('rejects incompatible versions or IDs, package identity mismatches and invalid source dependencies', () => {
    for (const apiVersion of ['1', '2', '3']) {
      const dir = fixture('ext.api-' + apiVersion, 'system', { apiVersion });
      expect(inspectInput(dir, core).packs[0].manifest.apiVersion).toBe(apiVersion);
    }
    const unknown = fixture('ext.api-mismatch', 'system', { apiVersion: '4' });
    expect(() => packDirectory(unknown)).toThrow(/清单/);
    const invalidId = fixture('stelaxis.reserved');
    expect(() => packDirectory(invalidId)).toThrow(/官方前缀/);
    const invalidVersion = fixture('ext.not-semver', 'system', { version: '1.00.0' });
    expect(() => packDirectory(invalidVersion)).toThrow(/SemVer/);
    const packageMismatch = fixture('ext.package-mismatch');
    write(path.join(packageMismatch, 'package.json'), '{"name":"ext.other","version":"1.0.0"}');
    expect(() => packDirectory(packageMismatch)).toThrow(/一致/);
    write(path.join(packageMismatch, 'package.json'), '{"name":"ext.package-mismatch","version":"1.0.0","dependencies":{"@stelaxis/core":"2.0.0"}}');
    expect(() => packDirectory(packageMismatch)).toThrow(/依赖/);
    const src = fixture('ext.import-mismatch');
    write(path.join(src, 'src', 'index.ts'), 'import "../../another-plugin/src/server.js";');
    expect(() => packDirectory(src)).toThrow(/非法路径/);
    const bundled = fixture('ext.product-import', 'system', { server: 'import "undeclared-runtime"; export default { activate() {} };' });
    expect(() => packDirectory(bundled)).toThrow(/未打包/);
    const badServer = fixture('ext.server-chunk', 'system', {
      server: 'import "./helper.mjs"; export default { activate() {} };',
    });
    write(path.join(badServer, 'dist', 'helper.mjs'), 'export const ready = true;');
    expect(() => packDirectory(badServer)).toThrow(/单文件 ESM/);
    const badClient = fixture('ext.client-chunk', 'system', { entry: { client: './dist/client.mjs' } });
    write(path.join(badClient, 'dist', 'client.mjs'), 'import "./chunk.mjs"; export default { };');
    expect(() => packDirectory(badClient)).toThrow(/未打包/);
  });

  it('rejects non-runtime ZIP entries, unsafe path forms and symbolic links', () => {
    const dir = fixture('ext.checked-zip');
    const valid = new AdmZip(packDirectory(dir).buffer);
    valid.addFile('dist/server.mjs.map', Buffer.from('unexpected'));
    const zipFile = path.join(root, 'foreign.zip');
    fs.writeFileSync(zipFile, valid.toBuffer());
    expect(() => inspectInput(zipFile, core)).toThrow(/未获准/);
    for (const name of ['../outside.txt', '/root.txt', 'D:/outside.txt', 'dist/CON.txt', 'dist/x:stream', 'dir/../x']) {
      expect(() => archiveName(name)).toThrow(/非法路径/);
    }
    const target = path.join(root, 'isolated-existing-dir');
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(dir, 'dist', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => packDirectory(dir)).toThrow(/符号链接/);
  });

  it('rejects secret defaults and inline maps instead of including them in an archive', () => {
    const unmasked = fixture('ext.secret-default', 'system', {
      settings: [{ key: 'token', label: '令牌', type: 'password', defaultValue: 'test-marker' }],
    });
    expect(() => packDirectory(unmasked)).toThrow(/秘密字段/);
    const inline = fixture('ext.inline-map', 'system', {
      server: cleanServer + '\n//# sourceMappingURL=data:application/json;base64,bG9jYWw=',
    });
    expect(() => packDirectory(inline)).toThrow(/内联源码地图/);
  });

  it('applies the same release-path allowlist to directories and ZIPs', () => {
    for (const entry of ['node_modules/pkg/main.mjs', 'dist/DebugOutput/server.mjs', 'dist/DEBUG/main.mjs']) {
      const id = 'ext.path-' + entry.length;
      const dir = fixture(id, 'system', { entry: { server: './' + entry } });
      write(path.join(dir, entry), cleanServer);
      expect(() => packDirectory(dir)).toThrow(/依赖或调试|正式 ESM/);
      expect(() => inspectInput(dir, core)).toThrow(/依赖或调试|正式 ESM/);

      const zip = new AdmZip();
      zip.addFile('stelaxis.plugin.json', fs.readFileSync(path.join(dir, 'stelaxis.plugin.json')));
      zip.addFile(entry, Buffer.from(cleanServer));
      const file = path.join(root, id + '.zip');
      fs.writeFileSync(file, zip.toBuffer());
      expect(() => inspectInput(file, core)).toThrow(/依赖或调试|正式 ESM/);
    }
  });

  it('rejects OAuth credentials in both final runtime modules and the manifest', () => {
    const secrets = [
      'export const oauthClientSecret = "local-fixture-sensitive";',
      'export const carrier = "LOCAL_OAUTH_TOKEN_MARKER";',
      'export const carrier = "ya29.local_fixture_access_token";',
    ];
    for (const [index, row] of secrets.entries()) {
      const dir = fixture('ext.oauth-' + index, 'system', { server: cleanServer + '\n' + row });
      expect(() => packDirectory(dir)).toThrow(/凭据/);
      const zip = new AdmZip();
      zip.addFile('stelaxis.plugin.json', fs.readFileSync(path.join(dir, 'stelaxis.plugin.json')));
      zip.addFile('dist/server.mjs', fs.readFileSync(path.join(dir, 'dist', 'server.mjs')));
      const file = path.join(root, 'oauth-' + index + '.zip');
      fs.writeFileSync(file, zip.toBuffer());
      expect(() => inspectInput(file, core)).toThrow(/凭据/);
    }
    const dir = fixture('ext.credential-default', 'system', {
      settings: [{ key: 'oauthClientSecret', label: '令牌', type: 'text', defaultValue: 'test-only-value' }],
    });
    expect(() => packDirectory(dir)).toThrow(/秘密字段/);

    const valid = fixture('ext.dynamic-credential', 'system', {
      server: cleanServer.replace('ctx.events.on(', 'ctx.settings.get("oauth_client_secret");\n    ctx.events.on('),
    });
    expect(packDirectory(valid).ids).toEqual(['ext.dynamic-credential']);
  });

  it('rejects total directory and expanded collection payloads even when each file fits', () => {
    const one = fixture('ext.budget-one', 'system', {
      entry: { server: './dist/server.mjs', client: './dist/client.mjs' },
    });
    write(path.join(one, 'dist', 'client.mjs'), 'export default { Page() { return null; } };');
    const release = packDirectory(one);
    const asZip = new AdmZip(release.buffer);
    const individual = asZip.getEntries().map((entry: { header: { size: number } }) => entry.header.size);
    const total = individual.reduce((sum: number, n: number) => sum + n, 0);
    const releaseFile = path.join(root, 'budget-single.zip');
    fs.writeFileSync(releaseFile, release.buffer);
    expect(total - 1).toBeGreaterThan(Math.max(...individual));
    expect(() => packDirectory(one, total - 1)).toThrow(/累计/);
    expect(() => inspectInput(one, core, total - 1)).toThrow(/累计/);
    expect(() => inspectInput(releaseFile, core, total - 1)).toThrow(/累计/);
    expect(packDirectory(one, total).buffer.equals(release.buffer)).toBe(true);

    fixture('ext.budget-two');
    const collection = packGroup(root, 'system', core);
    const collectionZip = new AdmZip(collection.buffer);
    let expanded = collectionZip.getEntry('stelaxis.collection.json').getData().length;
    const childSizes: number[] = [];
    for (const item of collectionZip.getEntries()) {
      if (!item.entryName.endsWith('.zip')) continue;
      const bytes = new AdmZip(item.getData()).getEntries()
        .reduce((sum: number, entry: { header: { size: number } }) => sum + entry.header.size, 0);
      childSizes.push(bytes);
      expanded += bytes;
    }
    const file = path.join(root, 'budget-collection.zip');
    fs.writeFileSync(file, collection.buffer);
    expect(expanded - 1).toBeGreaterThan(Math.max(...childSizes));
    expect(() => packGroup(root, 'system', core, expanded - 1)).toThrow(/累计/);
    expect(() => inspectInput(file, core, expanded - 1)).toThrow(/累计/);
    expect(inspectInput(file, core, expanded).packs).toHaveLength(2);
  });

});
