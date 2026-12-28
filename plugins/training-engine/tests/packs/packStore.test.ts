import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelPackStore, PackError } from '../../src/packs/packStore.js';
import { createPublicGitAdapter } from '../../src/packs/packGit.js';
import { contents, fixture, manifest, writeFixture, zipFixture } from './fixtures.js';

const id = 'community_moss';
const fixtures: ReturnType<typeof fixture>[] = [];
function setup(...args: Parameters<typeof fixture>) {
  const env = fixture(...args);
  fixtures.push(env);
  return env;
}
afterEach(() => {
  vi.restoreAllMocks();
  while (fixtures.length) fixtures.pop()!.dispose();
});

describe('static model pack catalog and launch approval', () => {
  it('keeps the three built-in families available and immutable', async () => {
    const { store, source, sourceDir, events } = setup();
    const list = await store.listModelPacks();
    expect(list.map((pack) => pack.id)).toEqual(['anima', 'krea2', 'moss_image']);
    for (const pack of list) {
      expect(pack.isBuiltin).toBe(true);
      expect(store.resolveForTrainingSync(pack.id).meta.family).toBe(pack.id);
      await expect(store.deleteModelPack(pack.id)).rejects.toMatchObject({ code: 'PACK_BUILTIN' });
      writeFixture(sourceDir, contents(manifest(pack.id, pack.id)));
      await expect(store.importModelPack(source)).rejects.toMatchObject({ code: 'PACK_BUILTIN' });
    }
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('validates every source file, never executes on import, and binds explicit approval to this installation', async () => {
    const { store, source, sourceDir, userDir, options, events } = setup();
    const imported = await store.importModelPack(source);
    expect(imported).toMatchObject({ id, isBuiltin: false });
    expect(events.emit).toHaveBeenCalledWith({ type: 'train.model_pack.changed' });
    expect(events.emit).toHaveBeenCalledTimes(1);
    const review = await store.reviewModelPack(id);
    expect(review.approved).toBe(false);
    expect(review.source).toEqual({ kind: 'local_dir', label: 'source' });
    expect(review.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(review.files.map(({ path }) => path)).toEqual(['README.md', 'adapter.py', 'lib/分词.py', 'pack.json']);
    await expect(store.resolveForTraining(id)).rejects.toMatchObject({ code: 'PACK_CONFIRMATION_REQUIRED' });
    expect(() => store.resolveForTrainingSync(id)).toThrow(PackError);
    const choice = { packId: id, sha256: review.sha256, installationId: review.installationId, accepted: true as const };
    await expect(store.confirmModelPack({ ...choice, sha256: 'a'.repeat(64) })).rejects.toMatchObject({ code: 'PACK_CONSENT_MISMATCH' });
    expect((await store.confirmModelPack(choice)).approved).toBe(true);
    const snapshot = new ModelPackStore(options).resolveForTrainingSync(id);
    expect(snapshot.contents.get('adapter.py')).toEqual(contents().get('adapter.py'));
    fs.writeFileSync(path.join(sourceDir, 'adapter.py'), '# separate source');
    expect((await store.resolveForTraining(id)).sha256).toBe(review.sha256);
    await expect(store.importModelPack(source)).rejects.toMatchObject({ code: 'PACK_EXISTS' });
    expect(await store.deleteModelPack(id)).toBe(true);
    expect(await store.deleteModelPack(id)).toBe(false);
    writeFixture(sourceDir, contents());
    await store.importModelPack(source);
    const installed = await store.reviewModelPack(id);
    expect(installed.sha256).toBe(review.sha256);
    expect(installed.installationId).not.toBe(review.installationId);
    expect(installed.approved).toBe(false);
    await expect(store.confirmModelPack(choice)).rejects.toMatchObject({ code: 'PACK_CONSENT_MISMATCH' });
    const fresh = { ...choice, installationId: installed.installationId };
    await store.confirmModelPack(fresh);
    fs.writeFileSync(path.join(userDir, id, 'lib', '分词.py'), '# changed');
    expect(() => store.resolveForTrainingSync(id)).toThrow(PackError);
    await expect(store.resolveForTraining(id)).rejects.toMatchObject({ code: 'PACK_INTEGRITY' });
    expect(snapshot.contents.get('lib/分词.py')).toEqual(contents().get('lib/分词.py'));
    expect((await store.listModelPacks()).map((p) => p.id)).not.toContain(id);
  });

  it('denies deletion on live or unresolved references and leaves the package intact', async () => {
    const env = setup();
    const { store, source, events, listResourceRefs } = env;
    await store.importModelPack(source);
    const refs = ['训练中', '等待开始'].map((refLabel) => ({ resourceType: 'model_pack' as const, resourceId: id, refLabel }));
    listResourceRefs.mockResolvedValueOnce(refs);
    await expect(store.deleteModelPack(id)).rejects.toMatchObject({ code: 'PACK_IN_USE', statusCode: 409, references: refs });
    expect(listResourceRefs).toHaveBeenCalledWith('model_pack', id);
    listResourceRefs.mockRejectedValueOnce(new Error('read unavailable'));
    await expect(store.deleteModelPack(id)).rejects.toMatchObject({ code: 'PACK_REFERENCE_UNKNOWN' });
    const offline = new ModelPackStore({ ...env.options, registry: {} });
    await expect(offline.deleteModelPack(id)).rejects.toMatchObject({ code: 'PACK_REFERENCE_UNKNOWN' });
    expect((await store.reviewModelPack(id)).meta.id).toBe(id);
    expect(events.emit).toHaveBeenCalledTimes(1);
    await store.deleteModelPack(id);
    expect(events.emit).toHaveBeenCalledTimes(2);
  });

  it('keeps the catalog unchanged if the staged directory cannot be published', async () => {
    const { store, source, events, userDir } = setup();
    const move = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('fixture failure'); });
    await expect(store.importModelPack(source)).rejects.toMatchObject({ code: 'PACK_IO_ERROR' });
    move.mockRestore();
    expect(events.emit).not.toHaveBeenCalled();
    expect(fs.readdirSync(userDir)).toEqual([]);
    const race = await Promise.allSettled([store.importModelPack(source), store.importModelPack(source)]);
    expect(race.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(events.emit).toHaveBeenCalledTimes(1);
  });

  it('accepts a zip containing a single wrapper directory and requires approval', async () => {
    const { store, root } = setup();
    const zip = path.join(root, 'model.zip');
    fs.writeFileSync(zip, zipFixture(contents(), 'source-v1/'));
    await store.importModelPack({ kind: 'zip', pathOrUrl: zip });
    const review = await store.reviewModelPack(id);
    expect(review.source).toEqual({ kind: 'zip', label: 'model.zip' });
    expect(review.approved).toBe(false);
    expect(review.files).toHaveLength(4);
  });

  it('pins Git to the resolved commit and checks for changes without replacing or executing the install', async () => {
    const old = '1'.repeat(40);
    const newer = '2'.repeat(40);
    let latest = old;
    const reader = vi.fn(async (url: URL) => {
      if (url.hostname === 'api.github.com') return Buffer.from(JSON.stringify({ sha: latest }));
      if (url.hostname === 'codeload.github.com' && url.pathname.endsWith('/zip/' + old)) return zipFixture(contents(), 'repo-root/');
      throw new Error('unexpected fixture request');
    });
    const { store, events } = setup(createPublicGitAdapter(reader));
    await store.importModelPack({ kind: 'git', pathOrUrl: 'https://github.com/example/pack.git' });
    const details = await store.reviewModelPack(id);
    expect(details.source).toEqual({ kind: 'git', label: 'https://github.com/example/pack', revision: old });
    expect(details.approved).toBe(false);
    latest = newer;
    const updates = await store.checkModelPackUpdates();
    expect(updates.find((item) => item.packId === id)).toMatchObject({ hasUpdate: true, latestRef: newer });
    expect(await store.reviewModelPack(id)).toEqual(details);
    expect(reader).toHaveBeenCalledTimes(3);
    expect(events.emit).toHaveBeenCalledTimes(1);
    reader.mockRejectedValueOnce(new Error('offline'));
    expect((await store.checkModelPackUpdates()).find((p) => p.packId === id)).toMatchObject({ latestRef: null, hasUpdate: false });
  });
});
