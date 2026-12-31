import { createHash, randomUUID } from 'node:crypto';
import { type ComputeProvider, type ComputeSession, type PluginContext, type RunRecord } from '@stelaxis/plugin-sdk';
import { ownsCompatSession } from './compatSession.js';
import type { ActiveRunControl } from './monitor.js';
import { shQuote } from './policy.js';
import { buildDetachedLaunchScript, checkCancel } from './trainLaunchHelpers.js';

const unknown = '训练启动回执待核对，已保留原会话和目录。请接回原实例，勿重复启动。';
const stale = () => new Error('兼容训练记录、目录或会话锁已变化，未接管原任务');
const validId = (v:unknown):v is string => typeof v==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v);
const pending = (r:RunRecord) => r.config.launchPending===true && r.status==='installing';

export function pendingCompatLaunch(ctx:PluginContext) {
  const active={kind:'train' as const,pluginId:ctx.pluginId,limit:200,activeOnly:true};
  return ctx.runs.listRuns(active).some(r=>r.pluginId===ctx.pluginId&&r.kind==='train'&&r.config.launchPending===true);
}

type Bound={ctx:PluginContext;run:RunRecord;session:ComputeSession;provider:ComputeProvider};
function identity({run,session:s}:Bound) {
  return createHash('sha256').update(JSON.stringify([run.id,run.remoteRunDir,run.engineId,s.providerId,s.id,
    s.accountId,s.name,s.endpoint,s.startedAt,s.hardware])).digest('hex');
}
function owned(job:Bound,current=job.ctx.runs.getRun(job.run.id)) {
  const {ctx,run,session,provider}=job;
  if(!current||!ownsCompatSession(ctx,run,session,current)||ctx.registry.getComputeProvider(run.providerId)!==provider||
      !run.engineId||!ctx.registry.getTrainingEngine(run.engineId))throw stale();
  return current;
}

function requirePending(job:Bound,nonce:string,current?:RunRecord|null) {
  const live=owned(job,current);
  if(live.config.compatSessionKey!==identity(job)||!pending(live)||live.config.compatLaunchId!==nonce)throw stale();
  return live;
}

function commit(job:Bound,nonce:string) {
  requirePending(job,nonce);
  const saved=job.ctx.runs.updateRun(job.run.id,{status:'running',config:{launchPending:false},
    metrics:{message:'训练进程已确认启动，正在采集实时进度'}});
  for(const r of [saved,job.ctx.runs.getRun(job.run.id)]){
    const current=owned(job,r);
    if(current.status!=='running'||current.config.launchPending!==false||current.config.compatLaunchId!==nonce)throw stale();
  }
}

function rootOf(run:RunRecord) {
  if(!/^[A-Za-z0-9_-]+$/.test(run.id)||run.remoteRunDir!=='/content/runs/'+run.id)throw stale();
  return run.remoteRunDir;
}

function prefix(root:string) {
  const path=shQuote(root);
  return 'set -eu\numask 077\ncd -- '+path+'\ntest "$(pwd -P)" = '+path+'\n';
}

export async function dispatchCompatLaunch(job:Bound,ctrl:ActiveRunControl,smokeSecretsPath:string) {
  const {ctx,run,provider,session}=job;
  const root=rootOf(run);
  const nonce=randomUUID();
  const accepted='STELAXIS_COMPAT_STARTED:'+nonce;
  const denied='STELAXIS_COMPAT_REJECTED:'+nonce;
  const script=prefix(root)+'test ! -e train.pid\ntest ! -L train.pid\ntest ! -e train.exit\ntest ! -L train.exit\n'+
    'mkdir -- .launch-claimed\nprintf "%s\\n" '+nonce+' > .launch-claimed/id\n'+
    'if [ ! -f _run_train.sh ] || [ -L _run_train.sh ]; then printf "%s\\n" '+denied+'; exit 73; fi\n'+
    buildDetachedLaunchScript(root,smokeSecretsPath)+'\ntest -s train.pid\nprintf "%s\\n" '+accepted;
  checkCancel(ctrl);
  const current=owned(job);
  if(current.status!=='installing'||current.config.launchPending!==false||current.config.compatLaunchId)throw stale();
  try {
    const saved=ctx.runs.updateRun(run.id,{config:{launchPending:true,compatLaunchId:nonce,compatSessionKey:identity(job)},
      metrics:{message:'正在核对训练进程启动结果'}});
    requirePending(job,nonce,saved);
    requirePending(job,nonce);
    checkCancel(ctrl);
  } catch(error) {
    const seen=ctx.runs.getRun(run.id);
    if(seen?.config.compatLaunchId===nonce&&ownsCompatSession(ctx,run,session,seen))
      ctx.runs.updateRun(run.id,{config:{launchPending:false}});
    throw error;
  }
  // From this boundary, a transport error can also mean that a live process lost its receipt.
  ctrl.launchDispatched=true;
  const result=await provider.exec(session,script,{timeoutMs:30000,signal:ctrl.abort.signal});
  if(ctrl.pluginDisposing)throw new Error(unknown);
  if(!result.ok && result.exitCode===73 && result.stdout.trim()===denied && !result.stderr.includes('STELAXIS_COMPAT_')){
    requirePending(job,nonce);
    const rejected=ctx.runs.updateRun(run.id,{config:{launchPending:false}});
    if(owned(job,rejected).config.launchPending!==false||owned(job).config.launchPending!==false)throw stale();
    ctrl.launchDispatched=false;
    throw new Error('目标会话已明确拒绝启动，启动文件不存在或不安全');
  }
  if(!result.ok||result.exitCode!==0||result.stdout.trim()!==accepted||result.stderr.includes('STELAXIS_COMPAT_'))throw new Error(unknown);
  commit(job,nonce);
}

export function deferCompatLaunch(ctx:PluginContext,run:RunRecord,session:ComputeSession) {
  const live=ctx.runs.getRun(run.id);
  if(!live||!pending(live)||!ownsCompatSession(ctx,run,session,live))return;
  ctx.runs.updateRun(run.id,{metrics:{message:unknown,autoStopped:false}});
  ctx.runs.appendLog(run.id,'warn',unknown);
}

export async function probeCompatLaunch(job:Bound,signal:AbortSignal) {
  const {run,session,provider}=job;
  const current=owned(job);
  const nonce=run.config.compatLaunchId;
  if(current.config.compatSessionKey!==identity(job)||!validId(nonce)||nonce!==current.config.compatLaunchId||current.config.launchPending!==run.config.launchPending||
      current.status!==run.status||(!pending(current)&&current.status!=='running'))throw stale();
  const receipt='STELAXIS_COMPAT_FOUND:'+nonce;
  const script=prefix(rootOf(run))+'test -d .launch-claimed\ntest ! -L .launch-claimed\n'+
    'test -f .launch-claimed/id\ntest ! -L .launch-claimed/id\ntest "$(wc -c < .launch-claimed/id)" -eq 37\n'+
    'test "$(cat .launch-claimed/id)" = '+nonce+'\n'+
    'for f in train.pid train.exit; do\n'+
    '  [ -f "$f" ] && [ ! -L "$f" ] && [ "$(wc -c < "$f")" -le 16 ] || continue\n'+
    '  value=$(cat -- "$f")\n  case "$value" in ""|*[!0-9]*) continue;; esac\n'+
    '  [ "$f" = train.exit ] || [ "$value" -gt 1 ] || continue\n'+
    '  printf "%s\\n" '+receipt+'\n  exit 0\ndone\nexit 1';
  signal.throwIfAborted();
  const result=await provider.exec(session,script,{timeoutMs:10000,signal});
  signal.throwIfAborted();
  if(!result.ok||result.exitCode!==0||result.stdout.trim()!==receipt||result.stderr.includes('STELAXIS_COMPAT_'))throw new Error(unknown);
  if(pending(current))commit(job,nonce);
  const attached=owned(job);
  if(attached.status!=='running'||attached.config.launchPending!==false||attached.config.compatLaunchId!==nonce)throw stale();
  return attached;
}
