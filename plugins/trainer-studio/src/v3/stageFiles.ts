import path from 'node:path';
import type {
  ComputeSession, PluginContext, RemoteTrainContext, TrainJobSpec, VerifiedModelInventory,
} from '@stelaxis/plugin-sdk';
import { shQuote } from '../policy.js';
import { checkRemoteDiskPreflight } from '../preflightDisk.js';
import type { ActiveRunControl } from '../monitor.js';
import { verifyPublishedCloudLayout } from './cloudLayout.js';
import { cloudInventory, deployCloudModels } from './cloudModels.js';
import { normalizeModelRoles } from './modelRoles.js';
import { fromFavorite } from './favorite.js';
import { mountDriveIfNeeded } from '../trainLaunchHelpers.js';
import { nativeId, remoteBase, type Job } from './prepare.js';
import { initialWeightName } from './checkpoints.js';
import { stageMediaAlbum } from './mediaAlbum.js';
import { mediaPackIssue } from '../datasetModes.js';

export interface Stage {
  ctx: PluginContext; id: string; job: Job; ctrl: ActiveRunControl; session: ComputeSession; remote: RemoteTrainContext;
}

export function remoteContext(id: string, attempt: number, driveSubdir?: string): RemoteTrainContext {
  const root = remoteBase(id, attempt);
  return { runId: id, remoteRunDir: root, remoteDatasetDir: root + '/datasets', remoteOutputDir: root + '/output',
    remoteSecretsPath: root + '/.secrets',
    driveOutputDir: driveSubdir ? '/content/drive/MyDrive/' + driveSubdir + '/output/' + path.posix.basename(root) : undefined };
}

function modelPath(root: string, member: string) {
  if (!member || member.split('/').some(p => !p || p.startsWith('.') || /[\x00-\x1f\\:`]/.test(p))) {
    throw new Error('模型分片路径无效');
  }
  return root + '/models/' + member;
}

export function specification(stage: Stage, probeId: string): TrainJobSpec {
  const { job, remote, id } = stage;
  const { plan, sources, model, resume } = job;
  const primary = sources.find(s => !s.isReg)!;
  const roles = Object.fromEntries(Object.entries(normalizeModelRoles(model?.roots ?? {})).map(
    ([role, relative]) => [role, modelPath(remote.remoteRunDir, relative)]));
  return { runId: id, engineId: nativeId, recipeId: plan.modelPackId, jobName: plan.jobName,
    datasetId: primary.id, datasetName: primary.name, datasetRemotePath: remote.remoteDatasetDir,
    triggerWord: plan.triggerWord, steps: plan.steps, learningRate: plan.learningRate, loraRank: plan.loraRank,
    batchSize: plan.batchSize, gradAccum: plan.gradAccum, saveEvery: plan.saveEvery,
    resolution: plan.datasets.find(d => !d.isReg)!.resolution[0]!, disableSampling: plan.disableSampling,
    cacheTextEmbeddings: plan.cacheTextEmbeddings,
    resumeCheckpointPath: resume && remote.remoteRunDir +
      (resume.mode === 'resumeStatePath' ? '/resume' : '/resume/' + initialWeightName(resume.files[0]!.path)),
    extraConfig: { stelaxisV3: plan.config, stelaxisProofId: job.proofId, stelaxisAssets: roles, __stelaxisSmokeProbeId: probeId,
      ...(primary.media?{__stelaxisMediaDigests:sources.map(s=>s.media?.digest)}:{}),
      __stelaxisHardware: stage.session.hardware, __stelaxisPrepareEnv: job.prepareEnv, __stelaxisSmokeRequested:job.smoke },
  };
}

export async function runScript(stage: Stage, script: string, failure: string, timeoutMs = 120000) {
  const { job, session, ctrl } = stage;
  const signal = ctrl.abort.signal;
  signal.throwIfAborted();
  const result = await job.target.provider.exec(session, script, { signal, timeoutMs });
  signal.throwIfAborted();
  if (!result.ok || result.exitCode !== 0) {
    const key = result.stdout?.match(/^STELAXIS_ENV_ISSUE:([a-z0-9_.-]{1,60})\s*$/m)?.[1];
    const detail: Record<string, string> = {
      device_count: '实际 CUDA 显卡数量不足，请核对所选硬件和进程数', bf16: '这张卡不支持原生 BF16，请调整精度或硬件',
      flash: '当前 PyTorch 缺少 Flash Attention', environment_changed: '环境与准备时不一致，请重新检查',
      wheel_install: '依赖安装失败，请核对目标会话的网络与 Python 兼容性', environment_exists: '本次运行目录已有环境，请重新检查',
    };
    throw new Error(key ? detail[key] ?? '会话缺少兼容的训练依赖 · ' + key : failure);
  }
  return result;
}

type StagedFile = { localPath: string; target: string; bytes: number; sha256: string };

async function push(stage: Stage, file: StagedFile, cache: boolean) {
  const { session, job, ctx, ctrl } = stage;
  const signal = ctrl.abort.signal;
  const storage = job.storageId ? ctx.registry.getStorageProvider(job.storageId) : null;
  const { localPath, target, bytes, sha256 } = file;
  signal.throwIfAborted();
  if (storage?.uploadLocalToSession && /\.(safetensors|bin|pt|pth|ckpt)$/i.test(target)) {
    const r = await storage.uploadLocalToSession({ session, localPath, remoteTargetPath: target, expectedSha256: sha256,
      useVerifiedCache: cache, signal });
    if (!r.ok || r.remotePath !== target || r.sha256 !== sha256 || r.bytes !== bytes) throw new Error('直传文件与原始清单不符');
    return;
  }
  const quoted = shQuote(target);
  await runScript(stage, 'set -eu\nmkdir -p -- ' + shQuote(path.posix.dirname(target)) +
    '\ntest ! -e ' + quoted + ' && test ! -L ' + quoted, '目标已存在或目录不可用');
  await job.target.provider.uploadFile(session, localPath, target, { signal });
  const source = [
    'import hashlib,sys', 'from pathlib import Path', 'p=Path(sys.argv[1])',
    'if not p.is_file() or p.resolve()!=p or p.stat().st_nlink!=1:raise ValueError()',
    'h=hashlib.sha256()', 'with p.open("rb") as f:', '    for b in iter(lambda:f.read(4194304),b""):h.update(b)',
    'if p.stat().st_size!=int(sys.argv[2]) or h.hexdigest()!=sys.argv[3]:raise ValueError()',
    'print("STELAXIS_VERIFIED:"+h.hexdigest())',
  ].join('\n');
  const result = await runScript(stage, 'python3 -I -B -c ' + shQuote(source) + ' ' + quoted + ' ' + bytes + ' ' +
    shQuote(sha256), '文件上传后校验未通过', 1800000);
  if (result.stdout.trim() !== 'STELAXIS_VERIFIED:' + sha256) throw new Error('缺少文件校验回执');
}

function transfers(root: string, model?: VerifiedModelInventory) {
  return (model?.files ?? []).map(f => ({ ...f, target: modelPath(root, f.relative) }));
}

export async function stageInputs(stage: Stage, beforeUpload?: () => Promise<void>) {
  const { job, session, ctrl, remote, ctx, id } = stage;
  const signal = ctrl.abort.signal;
  const provider = job.target.provider;
  const run = ctx.runs.getRun(id)!;
  const root = remote.remoteRunDir;
  const media=job.pack?.modality==='video'||job.pack?.modality==='edit';
  if(media&&(job.useDrive||session.driveMounted||!job.smoke||job.plan.mode!=='engine'||
      job.sources.some(item=>item.media?.kind!==job.pack?.modality)||remote.remoteDatasetDir!==root+'/datasets'))
    throw new Error('外装数据接口要求单步试跑、已复核相册和未挂载云盘的独立任务目录');
  const assets = transfers(root, job.model);
  const cloud = job.model ? cloudInventory(job.model,job.pack) : [];
  const resume = job.resume;
  const inputs = resume?.files.map(f => ({ localPath: f.path, sha256: f.sha256, bytes: f.size,
    target: root + '/resume/' + (resume.mode === 'resumeStatePath' ? path.basename(f.path) : initialWeightName(f.path)) })) ?? [];
  const bytes = [...assets, ...cloud, ...inputs, ...job.sources].reduce((sum, f) => sum + f.bytes, 0);
  const disk = await checkRemoteDiskPreflight({ provider, session, remoteDir: '/content', signal, assets: [{ approxBytes: bytes }] });
  if (!disk.ok || disk.code === 'REMOTE_DISK_CHECK_FAILED') throw new Error(disk.detail);
  await mountDriveIfNeeded({ ctx, run, ctrl, provider, effectiveUseDrive: job.useDrive, driveSubdir: job.driveSubdir }, session, []);
  if (job.useDrive) { session.driveMounted = true; ctx.runs.updateRun(id, { session }); }
  await runScript(stage, 'set -eu\numask 077\nmkdir -p -- /content/runs\ntest "$(realpath /content/runs)" = /content/runs\nmkdir -- ' +
    shQuote(root), '无法建立本次独立训练目录');
  await beforeUpload?.();
  signal.throwIfAborted();
  if(media){
    const fresh=(await job.engine.listModelPacks?.())?.find(pack=>pack.id===job.plan.modelPackId);
    if(!fresh||mediaPackIssue(fresh)||fresh.modality!==job.pack?.modality||fresh.family!==job.pack?.family||
        ctx.registry.getTrainingEngine(nativeId)!==job.engine)throw new Error('外装适配器或授权已变化');
    const folder=shQuote(remote.remoteDatasetDir);
    await runScript(stage,'set -eu\numask 077\nmkdir -- '+folder+'\ntest "$(realpath -- '+folder+')" = '+folder,
      '无法安全创建相册传输目录');
  }
  ctx.runs.updateRun(id, { status: 'uploading', metrics: { message: '正在传输训练素材与配套标注' } });
  for (const [i, item] of job.sources.entries()) {
    signal.throwIfAborted();
    const dst = remote.remoteDatasetDir + (job.sources.length > 1 ? '/' + i : '');
    if (item.media) {
      const dp=ctx.registry.getDatasetProvider(item.media.provider);
      if(!dp||!job.smoke||job.pack?.modality!==item.media.kind||job.plan.mode!=='engine')
        throw new Error('外装模型包与数据清单不再匹配');
      if (job.sources.length>1)await runScript(stage,'set -eu\numask 077\nmkdir -- '+shQuote(dst),
        '无法安全创建相册子目录');
      await stageMediaAlbum(dp,item.media,signal,({localPath,name,bytes,sha256})=>
        push(stage,{localPath,target:dst+'/'+name,bytes,sha256},false));
      continue;
    }
    if(job.pack?.modality==='video'||job.pack?.modality==='edit')throw new Error('缺少已核对的相册清单');
    const r = await provider.packAndUploadDir!(session, item.path, dst, { datasetOnly: true, captionExt: item.captionExt, signal });
    if (!r || r.fileCount < item.count || !(r.archiveBytes > 0)) throw new Error('传输后缺少训练素材');
  }
  for (const [i, file] of assets.entries()) {
    ctx.runs.updateRun(id, { metrics: { message: '正在核对模型文件 ' + (i + 1) + ' / ' + assets.length } });
    if (!await fromFavorite(stage, file)) await push(stage, file, job.cache);
  }
  await deployCloudModels(stage,cloud);
  if(cloud.length)await verifyPublishedCloudLayout(stage,[...assets,...cloud]);
  for (const file of inputs) await push(stage, file, false);
  signal.throwIfAborted();
}
