import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  TrainingHandoffSchema, TrainStateManifestSchema, VerifiedHandoffSchema,
  type ComputeProvider, type ComputeSession, type PluginContext, type TrainTelemetryEventV3,
  type VerifiedHandoff, type TrainingHandoff,
} from '@stelaxis/plugin-sdk';
import { validateSafetensorsFile } from '../safetensorsCheck.js';

const manifestName = 'state_manifest.json';

/** Preserve Diffusers' normalized format tag on older exports. Never use a user-supplied basename as a target. */
export function initialWeightName(source: string): string {
  const name = path.basename(source).toLowerCase();
  if (name === 'training.safetensors') throw new Error('训练状态不能作为初始化权重');
  return name === 'pytorch_lora_weights.safetensors' ? 'pytorch_lora_weights.safetensors' : 'init.safetensors';
}

async function direct(p: string, directory = false) {
  const st = await fs.promises.lstat(p);
  if (!path.isAbsolute(p) || await fs.promises.realpath(p) !== path.resolve(p) || st.isSymbolicLink()
      || (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1 || !st.size)) {
    throw new Error('断点必须使用独立的本机文件');
  }
  return st;
}

export async function verifyLocal(file: string, signal: AbortSignal, sha256?: string, size?: number) {
  signal.throwIfAborted();
  const st = await direct(file);
  if (size !== undefined && st.size !== size) throw new Error('文件大小与记录不符');
  const sha = createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { signal })) sha.update(chunk);
  const hash = sha.digest('hex');
  const end = await direct(file);
  if (st.size !== end.size || st.mtimeMs !== end.mtimeMs || st.ino !== end.ino || (sha256 && hash !== sha256)) {
    throw new Error('文件已变更或摘要与记录不符');
  }
  if (/\.safetensors$/i.test(file) && !(await validateSafetensorsFile(file)).ok) throw new Error('权重张量文件无效');
  return { path: file, size: st.size, sha256: hash };
}

export async function stateList(h: VerifiedHandoff, signal: AbortSignal) {
  const state = h.state!;
  await direct(state.path, true);
  const file = path.join(state.path, manifestName);
  if ((await direct(file)).size > 65536) throw new Error('断点清单大小异常');
  const raw = await fs.promises.readFile(file);
  signal.throwIfAborted();
  if (createHash('sha256').update(raw).digest('hex') !== state.manifestSha256) throw new Error('状态清单摘要不一致');
  const doc = TrainStateManifestSchema.parse(JSON.parse(raw.toString('utf8')));
  if (doc.step !== h.step || doc.checkpoint.sha256 !== h.weights.sha256 || doc.checkpoint.name !== path.basename(h.weights.path)) {
    throw new Error('断点与本轮权重或实际步数不一致');
  }
  return doc;
}

export async function resumeFiles(ctx: PluginContext, input: unknown, signal: AbortSignal) {
  const h = TrainingHandoffSchema.parse(input);
  const source = ctx.runs.getRun(h.runId);
  const expected = source?.metrics.verifiedHandoff;
  if (!source || source.pluginId !== ctx.pluginId || source.legacyReadOnly || source.kind !== 'train'
      || !['completed', 'paused', 'failed', 'stopped'].includes(source.status) || !expected ||
      JSON.stringify(TrainingHandoffSchema.parse({ ...expected, runId: source.id, handoffMode: h.handoffMode })) !== JSON.stringify(h)) {
    throw new Error('断点与来源任务不一致');
  }
  const w = await verifyLocal(h.weights.path, signal, h.weights.sha256, h.weights.size);
  if (h.handoffMode === 'initWeightsPath') return { h, files: [w] };
  const { files } = await verifiedState(h, signal);
  return { h, files };
}

export async function verifiedState(h: VerifiedHandoff, signal: AbortSignal) {
  const state = h.state!;
  const doc = await stateList(h, signal);
  if ((await fs.promises.readdir(state.path)).length !== 3) throw new Error('断点文件集合不完整');
  const files = [await verifyLocal(path.join(state.path, manifestName), signal, state.manifestSha256)];
  for (const [name, entry] of Object.entries(doc.files)) {
    files.push(await verifyLocal(path.join(state.path, name), signal, entry.sha256, entry.size));
  }
  return { doc, files };
}

export function nextHandoff(ctx: PluginContext, id: string, mode: TrainingHandoff['handoffMode']) {
  return TrainingHandoffSchema.parse({ ...ctx.runs.getRun(id)?.metrics.verifiedHandoff, runId: id, handoffMode: mode });
}

export async function syncCheckpoint(ctx: PluginContext, id: string, provider: ComputeProvider,
  session: ComputeSession, output: string, event: TrainTelemetryEventV3, signal: AbortSignal) {
  const { step, checkpointPath: remote, checkpointSha256, statePath, stateManifestSha256 } = event;
  const metrics = ctx.runs.getRun(id)?.metrics;
  const previous = metrics?.verifiedHandoff;
  if (!step || !remote || !checkpointSha256 || !remote.startsWith(output + '/') || path.posix.dirname(remote) !== output ||
      !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.safetensors$/u.test(path.posix.basename(remote))
      || !!statePath !== !!stateManifestSha256 || (statePath && (path.posix.dirname(statePath) !== output + '/state'
        || !/^state_step_\d+_[a-f0-9]+$/.test(path.posix.basename(statePath))))
      || !/^[a-z0-9-]+$/i.test(id)) throw new Error('断点路径不属于本次训练');
  if (previous && previous.step > step) throw new Error('忽略倒退的断点步数');
  if (metrics?.lastSyncedCheckpoint?.remotePath === remote && previous && previous.step === step &&
      previous.weights.sha256 === checkpointSha256 &&
      previous.state?.manifestSha256 === stateManifestSha256 && path.basename(previous.weights.path) === path.posix.basename(remote)) {
    if (!event.status) return previous;
    try {
      await verifyLocal(previous.weights.path, signal, previous.weights.sha256, previous.weights.size);
      const reason = previous.state && (await verifiedState(previous, signal)).doc.reason;
      if (event.status !== 'paused' || reason === 'pause') return previous;
    } catch {
      signal.throwIfAborted();
      ctx.runs.appendLog(id, 'warn', '最终复核发现本机副本已变化，正在从原会话重新回传');
    }
  }
  const outputRoot = path.resolve(ctx.settings.getCore<string>('outputDir','').trim() || path.join(ctx.appDataRoot,'output'));
  if (path.parse(outputRoot).root === outputRoot) throw new Error('检查点需要专用输出目录');
  await direct(outputRoot, true);
  const checkpoints = path.join(outputRoot,'checkpoints');
  const base = path.join(checkpoints,id);
  for (const dir of [checkpoints,base]) {
    try { await fs.promises.mkdir(dir); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
    await direct(dir,true);
  }
  const token = randomUUID();
  const stage = path.join(base, '.tmp-' + token);
  const target = path.join(base, token);
  await fs.promises.mkdir(stage);
  const name = path.posix.basename(remote);
  try {
    const storageId = ctx.runs.getRun(id)?.config.__stelaxisStorageProviderId;
    const storage = typeof storageId === 'string' && storageId ? ctx.registry.getStorageProvider(storageId) : null;
    const download = async (src: string, dst: string, bytes?: number, sha256?: string) => {
      if (!bytes || !sha256 || !storage?.returnFile) return provider.downloadFile(session, src, dst, { signal });
      const receipt = await storage.returnFile({ session, remotePath: src, localPath: dst, signal, expected: { bytes, sha256 } });
      if (receipt.path !== dst || receipt.sha256 !== sha256 || receipt.bytes !== bytes) throw new Error('回传凭证与文件不匹配');
    };
    const file = path.join(stage, name);
    await download(remote, file, event.checkpointBytes, checkpointSha256);
    const weights = await verifyLocal(file, signal, checkpointSha256, event.checkpointBytes);
    const handoff: VerifiedHandoff = { step, weights };
    if (statePath && stateManifestSha256) {
      const folder = path.join(stage, 'state');
      await fs.promises.mkdir(folder);
      handoff.state = { path: folder, manifestSha256: stateManifestSha256 };
      await download(statePath + '/' + manifestName, path.join(folder, manifestName));
      const state = await stateList(handoff, signal);
      if (event.saveReason && event.saveReason !== state.reason) throw new Error('状态保存原因不一致');
      if (event.status === 'paused' && state.reason !== 'pause') throw new Error('状态未证明暂停完成');
      for (const [key, item] of Object.entries(state.files)) {
        const local = path.join(folder, key);
        await download(statePath + '/' + key, local, item.size, item.sha256);
        await verifyLocal(local, signal, item.sha256, item.size);
      }
    }
    if (event.status === 'paused' && !handoff.state) throw new Error('缺少暂停状态');
    signal.throwIfAborted();
    handoff.weights.path = path.join(target, name);
    if (handoff.state) handoff.state.path = path.join(target, 'state');
    const saved = VerifiedHandoffSchema.parse(handoff);
    await fs.promises.rename(stage, target);
    const info = { runId: id, localPath: saved.weights.path, remotePath: remote, fileName: name, bytes: weights.size,
      sha256: weights.sha256, step, syncedAt: Date.now(), verified: true as const };
    if (!ctx.runs.updateRun(id, { metrics: { verifiedHandoff: saved, lastSyncedCheckpoint: info } })) {
      throw new Error('权重已留存，本轮记录未更新');
    }
    ctx.events.emit({ type: 'train.checkpoint.saved', runId: id, step, remotePath: remote,
      syncedLocalPath: saved.weights.path, verified: true, sha256: weights.sha256 });
    return saved;
  } finally {
    if (path.dirname(stage) === base) await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}
