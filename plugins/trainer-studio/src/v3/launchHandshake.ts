import { computeSessionKey, type ComputeSession, type PluginContext, type RunRecord } from '@stelaxis/plugin-sdk';
import type { ActiveRunControl } from '../monitor.js';
import { isProtectedGpu, shQuote } from '../policy.js';
import { buildDetachedLaunchScript } from '../trainLaunchHelpers.js';
import { sameSession } from './compute.js';
import { nativeId, remoteBase } from './prepare.js';
import { runScript, type Stage } from './stageFiles.js';

type Attempt = { ctx:PluginContext; id:string; session:ComputeSession; remote:{remoteRunDir:string} };
const receipt = 'STELAXIS_LAUNCH_FOUND';

const prelaunch = (run: RunRecord) => run.status === 'installing' || run.status === 'uploading';
const unresolved = '正式启动结果未确认。原会话与任务目录已保留，请接回原会话核对。';

export class LaunchOwnershipLost extends Error {
  constructor() { super('训练记录或会话占用已变化'); }
}
export class LaunchOutcomeUnknown extends Error {
  constructor(readonly attempt:Attempt) { super(unresolved); }
}

export function ownedAttempt(attempt: Attempt, run=attempt.ctx.runs.getRun(attempt.id)): RunRecord | undefined {
  const {ctx,id,session,remote} = attempt;
  const launchAttempt = run?.config.launchAttempt;
  if (typeof launchAttempt !== 'number' || !Number.isSafeInteger(launchAttempt) || launchAttempt < 1 ||
      remoteBase(id,launchAttempt) !== remote.remoteRunDir ||
      !run || run.id !== id || run.kind !== 'train' || run.legacyReadOnly || run.pluginId !== ctx.pluginId ||
      run.engineId !== nativeId || run.providerId !== session.providerId || run.remoteRunDir !== remote.remoteRunDir ||
      !run.session || run.session.status !== 'running' || !sameSession(run.session,session) ||
      ctx.runs.getSessionLockOwner?.(computeSessionKey(session))?.ownerRunId !== id) return undefined;
  return run;
}

function pending(attempt: Attempt, run?: RunRecord | null) {
  const current = ownedAttempt(attempt,run);
  return !!current && (prelaunch(current) || current.status === 'running') && current.config.launchPending === true;
}

export function warnUncertainLaunch(error: LaunchOutcomeUnknown) {
  const {ctx,id} = error.attempt;
  if (!pending(error.attempt)) {
    ctx.logger.warn(unresolved);
    return;
  }
  ctx.runs.updateRun(id,{metrics:{message:unresolved,autoStopped:false}});
  ctx.runs.appendLog(id,'warn',unresolved);
}

export function assertBeforeDispatch(stage: Stage) {
  stage.ctrl.abort.signal.throwIfAborted();
  const run = ownedAttempt(stage);
  if (!run || !prelaunch(run) || run.config.launchPending !== false) throw new LaunchOwnershipLost();
}

function commitRunning(attempt: Attempt) {
  if (!pending(attempt)) throw new LaunchOutcomeUnknown(attempt);
  const saved = ownedAttempt(attempt,attempt.ctx.runs.updateRun(attempt.id,{
    status:'running',config:{launchPending:false},metrics:{message:'训练中',preflightOk:true},
  }));
  const live = ownedAttempt(attempt);
  if (!saved || saved.status !== 'running' || saved.config.launchPending !== false ||
      !live || live.status !== 'running' || live.config.launchPending !== false) throw new LaunchOutcomeUnknown(attempt);
}

export async function dispatchLaunch(stage: Stage, revalidate: () => Promise<void>, startupKey?: string) {
  const {ctx,id,ctrl,session,remote,job} = stage;
  const provider = job.target.provider;
  const root = shQuote(remote.remoteRunDir);
  const script = 'set -eu\numask 077\ncd -- ' + root + '\ntest "$(pwd -P)" = ' + root +
    '\ntest -f _run_train.sh\ntest ! -L _run_train.sh\ntest ! -e train.pid\ntest ! -L train.pid\n' +
    'test ! -e train.exit\ntest ! -L train.exit\nmkdir -- .launch-claimed\n' +
    buildDetachedLaunchScript(remote.remoteRunDir,'') + '\ntest -s train.pid\nprintf "%s\\n" '+receipt;
  assertBeforeDispatch(stage);
  // Disarm only this new, non-protected startup deadline before trying to bring the trainer up.
  if (startupKey && !job.target.reuse && session.reused === false && !isProtectedGpu(session.hardware,session.gpuName) &&
      session.autoStopAt && provider.completeStartup) {
    await provider.completeStartup(session,startupKey);
    session.autoStopAt = null;
    session.watchdogArmed = false;
  }
  assertBeforeDispatch(stage);
  // Upload and deadline disarming are asynchronous. A previously granted approval
  // may no longer exist, so verify the same sealed bundle before recording intent.
  await revalidate();
  assertBeforeDispatch(stage);
  const saved = ctx.runs.updateRun(id,{session,config:{launchPending:true},metrics:{message:'正在启动训练进程'}});
  if (!saved) {
    assertBeforeDispatch(stage);
    throw new Error('无法保存正式启动状态');
  }
  if (!pending(stage,saved) || !pending(stage)) throw new LaunchOwnershipLost();
  if (ctrl.abort.signal.aborted) {
    ctx.runs.updateRun(id,{config:{launchPending:false}});
    ctrl.abort.signal.throwIfAborted();
  }
  // Any response after this call may have been lost after the process was actually started.
  ctrl.launchDispatched = true;
  try {
    const result = await runScript(stage,script,unresolved);
    if (result.stdout.trim() !== receipt) throw new Error(unresolved);
    commitRunning(stage);
  } catch {
    throw new LaunchOutcomeUnknown(stage);
  }
}

export async function recoverLaunch(attempt: Attempt, ctrl: ActiveRunControl) {
  if (!pending(attempt) || !ctrl.provider) throw new LaunchOwnershipLost();
  const root = shQuote(attempt.remote.remoteRunDir);
  const script = 'set -eu\ncd -- ' + root + '\ntest "$(pwd -P)" = ' + root + '\n' +
    'for f in train.pid train.exit; do\n' +
    '  [ -f "$f" ] && [ ! -L "$f" ] && [ "$(wc -c <"$f")" -le 16 ] || continue\n' +
    '  value=$(cat -- "$f")\n  case "$value" in ""|*[!0-9]*) continue;; esac\n' +
    '  [ "$f" = train.exit ] || [ "$value" -gt 1 ] || continue\n' +
    '  printf "%s\\n" '+receipt+'\n  exit 0\ndone\nexit 1';
  const signal = ctrl.abort.signal;
  signal.throwIfAborted();
  const result = await ctrl.provider.exec(attempt.session,script,{signal,timeoutMs:20000}).catch(() => null);
  signal.throwIfAborted();
  if (!result?.ok || result.exitCode !== 0 || result.stdout.trim() !== receipt)
    throw new LaunchOutcomeUnknown(attempt);
  commitRunning(attempt);
}
