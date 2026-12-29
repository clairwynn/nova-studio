import { randomUUID } from 'node:crypto';
import type { ExecResult } from '@stelaxis/plugin-sdk';
import { buildDetachedLaunchScript, uploadRemoteFile } from '../trainLaunchHelpers.js';
import { parseAndVerifySmokeCompletion } from '../smokeRecordParser.js';
import { shQuote } from '../policy.js';
import { nativeId } from './prepare.js';
import { record, text } from './compute.js';
import { runScript, specification, stageInputs, type Stage } from './stageFiles.js';

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
const integer = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const prefix = '__STELAXIS_SMOKE_RESULT__ ';

export function verifyProbe(result: ExecResult, input: {
  id: string; probeId: string; cpu: boolean; output: string; drive?: string; vram?: number; accumulation: number;
}) {
  const { id, probeId, cpu, accumulation } = input;
  const lines = result.stdout.split(/\r?\n/).filter(l => l.startsWith(prefix));
  if (!result.ok || result.exitCode !== 0 || lines.length !== 1 || result.stderr.includes(prefix)
      || Buffer.byteLength(lines[0]!) > 65536) throw new Error('缺少唯一的单步试跑回执');
  const r = record(JSON.parse(lines[0]!.slice(prefix.length)));
  if (r.version !== 1 || r.kind !== 'one_step_train' || r.status !== 'ok' || r.engine !== nativeId
      || r.probeId !== probeId || r.runId !== id || r.cuda !== !cpu || r.stepEvidenceSource !== 'pytorch_hooks'
      || r.executedSteps !== 1 || !integer(r.startStep) || !integer(r.endStep) || r.endStep !== r.startStep + 1
      || r.totalSteps !== r.endStep || r.optimizerSteps !== 1 || r.forwardSteps !== accumulation || r.backwardSteps !== accumulation
      || !positive(r.gradNorm) || !positive(r.maxUpdateRatio) || typeof r.loss !== 'number' || !Number.isFinite(r.loss)
      || r.savedCheckpoints !== 0 || !positive(r.stepDurationSec) || !/^stelaxis-probe-[a-z0-9_-]+$/i.test(text(r.isolatedOutputDir))) {
    throw new Error('试跑未证明本次作业独立完成了一次参数更新');
  }
  if (!cpu) {
    const parsed = parseAndVerifySmokeCompletion({ ...result, expectedRunId: id, expectedProbeId: probeId,
      formalOutputDir: input.output, driveOutputDir: input.drive, gpuTotalVramGb: input.vram });
    if (!parsed.ok) throw new Error(parsed.detail);
    if (parsed.record.peakVramSource !== 'cuda_max_memory') throw new Error('缺少 GPU 实测显存峰值');
  }
  return { seconds: r.stepDurationSec, peakGb: !cpu && positive(r.peakVramGb) ? r.peakVramGb : null };
}

export async function launch(stage: Stage, startupKey?: string) {
  const { job, id, ctx, ctrl, session, remote } = stage;
  const provider = job.target.provider;
  const signal = ctrl.abort.signal;
  const probeId = randomUUID();
  const spec = specification(stage, probeId);
  const { engine } = job;
  const files = engine.buildJobFiles(spec, remote);
  const install = engine.buildInstallScript(remote, spec);
  const probe = job.smoke ? engine.buildSmokeTestScript?.(spec, remote) : undefined;
  if (job.smoke && !probe) throw new Error('训练器无法执行受控单步试跑');
  const start = engine.buildLaunchScript(spec, remote);
  const installEnvironment = async () => {
    ctx.runs.updateRun(id, { status: 'installing', metrics: { message: '正在核对运行环境和训练器文件' } });
    for (const f of files) {
      signal.throwIfAborted();
      await uploadRemoteFile(provider, session, f, signal);
    }
    await runScript(stage, install, '训练环境准备未通过，请核对运行依赖和安装脚本', 1800000);
  };
  if (job.plan.mode === 'engine') await stageInputs(stage, installEnvironment);
  else {
    await stageInputs(stage);
    await installEnvironment();
  }
  if (probe) {
    ctx.runs.updateRun(id, { metrics: { message: '正在隔离目录执行单步试跑' } });
    const result = await runScript(stage, probe, '单步试跑未通过，未启动正式训练', 600000);
    const proof = verifyProbe(result, { id, probeId, cpu: session.hardware === 'CPU',
      output: remote.remoteOutputDir, drive: remote.driveOutputDir, vram: job.target.availableVramGb,
      accumulation: job.plan.gradAccum });
    ctx.runs.appendLog(id, 'info', '单步试跑通过 · ' + proof.seconds.toFixed(2) + ' 秒' +
      (proof.peakGb ? ' · 显存峰值 ' + proof.peakGb.toFixed(2) + ' GB' : ' · CPU'));
    ctx.runs.updateRun(id, { config: { probeResult: proof } });
  }
  const root = remote.remoteRunDir;
  // Rebuild after uploads and the probe to catch revocation and pack changes.
  if (ctx.registry.getTrainingEngine(nativeId) !== engine || engine.buildLaunchScript(spec, remote) !== start) {
    throw new Error('插件状态、训练计划或模型包已变更');
  }
  await uploadRemoteFile(provider, session, { remotePath: root + '/_run_train.sh', content: start, mode: '0600' }, signal);
  signal.throwIfAborted();
  // A setup deadline must never kill a running or paused trainer, or interrupt delivery.
  if (startupKey && !job.target.reuse && session.reused === false && session.autoStopAt && provider.completeStartup) {
    await provider.completeStartup(session, startupKey);
    session.autoStopAt = null;
    session.watchdogArmed = false;
    signal.throwIfAborted();
  }
  ctx.runs.updateRun(id, { session, config: { launchPending: true }, metrics: { message: '正在启动训练进程' } });
  const quoted = shQuote(root);
  const script = 'set -eu\numask 077\ntest ! -e ' + quoted + '/train.pid\ntest ! -e ' + quoted + '/train.exit\n' +
    buildDetachedLaunchScript(root, '') + '\ntest -s ' + quoted + '/train.pid';
  await runScript(stage, script, '无法确认训练进程是否启动，请核对原会话');
  ctx.runs.updateRun(id, { status: 'running', config: { launchPending: false }, metrics: { message: '训练中', preflightOk: true } });
}
