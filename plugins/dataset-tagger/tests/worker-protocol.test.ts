import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DatasetMedia, PluginContext, StelaxisEvent } from '@stelaxis/plugin-sdk';
import { SettingsInput } from '../src/settings.js';

interface FakeChild extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
  kill: () => boolean;
}

const spawnMock = vi.fn();
vi.mock('node:child_process', () => ({ spawn: (...args: unknown[]) => spawnMock(...args) }));

function makeFakeWorker(behavior: (msg: Record<string, unknown>, child: FakeChild) => void): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    if (!child.killed) {
      child.killed = true;
      queueMicrotask(() => child.emit('close', 0, 'SIGTERM'));
    }
    return true;
  };
  let buf = '';
  child.stdin.setEncoding('utf8').on('data', (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      behavior(JSON.parse(line) as Record<string, unknown>, child);
    }
  });
  return child;
}

let tmpDir: string;
let profile: ReturnType<typeof SettingsInput.parse>;

beforeEach(() => {
  spawnMock.mockReset();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sx-wd14-proto-'));
  const py = path.join(tmpDir, 'python.exe');
  const onnx = path.join(tmpDir, 'model.onnx');
  const csv = path.join(tmpDir, 'tags.csv');
  fs.writeFileSync(py, 'stub');
  fs.writeFileSync(onnx, 'weights');
  fs.writeFileSync(csv, 'name,category\n1girl,0\n');
  profile = SettingsInput.parse({ backendId: 'wd14', python: py, onnx, csv, threshold: 0.35 });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

it('reuses one resident JSONL worker across 100 images and reports executionProvider', async () => {
  const { createLocalRuntime } = await import('../src/local.js');
  spawnMock.mockImplementation(() => makeFakeWorker((msg, child) => {
    if (msg.mode === 'load') child.stdout.write(JSON.stringify({ provider: 'DmlExecutionProvider' }) + '\n');
    else if (msg.mode === 'wd14') child.stdout.write(JSON.stringify({ result: ['1girl', 'solo'] }) + '\n');
  }));

  const runtime = createLocalRuntime(5_000);
  try {
    const signal = new AbortController().signal;
    for (let i = 0; i < 100; i++) {
      expect(await runtime.recognize(profile, Uint8Array.from([i & 255]), signal)).toEqual({
        tags: ['1girl', 'solo'],
        provider: 'DmlExecutionProvider',
      });
    }
    expect(spawnMock).toHaveBeenCalledTimes(1);
  } finally {
    await runtime.stop();
  }
});

it('redacts stderr paths/secrets, preserves trailing exception names, exits on idle, and aborts immediately', async () => {
  const { createLocalRuntime } = await import('../src/local.js');
  let mode: 'fail' | 'ok' | 'hang' = 'fail';
  const children: FakeChild[] = [];
  spawnMock.mockImplementation(() => {
    const child = makeFakeWorker((msg, c) => {
      if (mode === 'fail') {
        const syntheticPath = ['C:', 'Users', 'secret', 'private.py'].join('\\');
        c.stderr.write(`File "${syntheticPath}", line 1\nModuleNotFoundError: secret_token_xyz`);
        c.kill();
        return;
      }
      if (msg.mode === 'load') {
        c.stdout.write(JSON.stringify({ provider: 'CPUExecutionProvider' }) + '\n');
      } else if (msg.mode === 'wd14') {
        if (mode === 'hang') return;
        c.stdout.write(JSON.stringify({ result: ['cat'] }) + '\n');
      }
    });
    children.push(child);
    return child;
  });

  const runtime = createLocalRuntime(40);
  try {
    const signal = new AbortController().signal;
    await expect(runtime.recognize(profile, Uint8Array.from([1]), signal)).rejects.toSatisfy((err: Error) => {
      expect(err.message).toContain('ModuleNotFoundError');
      expect(err.message).not.toContain('secret_token_xyz');
      expect(err.message).not.toContain('private.py');
      return true;
    });

    mode = 'ok';
    expect(await runtime.recognize(profile, Uint8Array.from([2]), signal)).toEqual({
      tags: ['cat'],
      provider: 'CPUExecutionProvider',
    });
    const idleChild = children.at(-1)!;
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(idleChild.killed).toBe(true);

    // Respawn on next call, then abort mid-request
    mode = 'hang';
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(runtime.recognize(profile, Uint8Array.from([3]), preAborted.signal)).rejects.toThrow('取消');
    const controller = new AbortController();
    const pending = runtime.recognize(profile, Uint8Array.from([3]), controller.signal);
    const rejected = expect(pending).rejects.toThrow('取消');
    await new Promise<void>(resolve => setImmediate(resolve));
    const activeChild = children.at(-1)!;
    expect(activeChild.killed).toBe(false);
    controller.abort();
    await rejected;
    expect(activeChild.killed).toBe(true);
  } finally {
    await runtime.stop();
  }
});

it('tags both sides of a pair with wd14 and reports executionProvider on progress events', async () => {
  const { tagJobs } = await import('../src/job.js');
  let callIndex = 0;
  spawnMock.mockImplementation(() => makeFakeWorker((msg, child) => {
    if (msg.mode === 'load') child.stdout.write(JSON.stringify({ provider: 'CUDAExecutionProvider' }) + '\n');
    else if (msg.mode === 'wd14') {
      callIndex++;
      child.stdout.write(JSON.stringify({ result: callIndex === 1 ? ['1girl', 'blue_hair'] : ['blue_hair', 'smile'] }) + '\n');
    }
  }));

  const db = new Map<string, unknown>();
  const events: StelaxisEvent[] = [];
  const reads: string[] = [];
  const writes: [string, string][] = [];
  const pairItem: DatasetMedia = {
    filename: 'source/a.png', peer: 'target/a.png', captionFile: 'captions/a.txt',
    caption: 'existing', revision: 'r1', captionStatus: 'ok', captionEditable: true,
    kind: 'pair', size: 10, width: 512, height: 512, lowRes: false, corrupted: false, transparent: false,
  };
  const provider = {
    listMedia: async () => [pairItem],
    readMedia: async (_id: string, name: string) => { reads.push(name); return { bytes: Buffer.from(name), mime: 'image/png' }; },
    saveCaption: async (_id: string, name: string, text: string) => { writes.push([name, text]); },
  };
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const ctx = {
    dataDir: tmpDir,
    subscriptions: [],
    registry: {
      getDatasetProvider: () => provider,
    },
    settings: {
      get: (k: string, d: unknown) => db.get(k) ?? d,
      set: (k: string, v: unknown) => { db.set(k, JSON.parse(JSON.stringify(v))); },
    },
    events: {
      emit: (e: StelaxisEvent) => {
        events.push(e);
        if (e.type === 'dataset.tagger.progress' && e.stage !== 'running') finish();
      },
    },
  } as unknown as PluginContext;

  const jobs = tagJobs(ctx);
  try {
    jobs.config.save(profile);
    await jobs.start({
      backendId: 'wd14', datasetId: 'pairs', scope: 'all', mode: 'tags',
      overwriteMode: 'append', triggerPrefix: 'style_x',
    });
    await done;
    expect(reads).toEqual(['source/a.png', 'target/a.png']);
    expect(writes).toEqual([['source/a.png', 'style_x, existing, 1girl, blue_hair, smile']]);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(events.some(e => e.type === 'dataset.tagger.progress' && 'executionProvider' in e && e.executionProvider === 'CUDAExecutionProvider')).toBe(true);
  } finally {
    await ctx.subscriptions[0]!.dispose();
  }
});
