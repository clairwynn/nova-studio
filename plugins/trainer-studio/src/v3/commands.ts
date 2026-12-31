import { createHash } from 'node:crypto';
import {
  computeSessionKey, TrainControlCommandSchema, type PluginContext, type RunRecord,
} from '@stelaxis/plugin-sdk';
import { shQuote } from '../policy.js';
import type { ActiveRunControl } from '../monitor.js';
import { record, sameSession } from './compute.js';
import { nativeId } from './prepare.js';
import { remoteContext } from './stageFiles.js';

export function checkedRun(ctx: PluginContext, id: string) {
  const run = ctx.runs.getRun(id);
  if (!run || run.kind !== 'train' || run.legacyReadOnly || run.pluginId !== ctx.pluginId || run.engineId !== nativeId) {
    throw new Error('当前记录不是可操作的内置训练任务');
  }
  return run;
}

export async function liveIdentity(ctx: PluginContext, run: RunRecord, ctrl: ActiveRunControl) {
  const { provider, session, engine } = ctrl;
  if (!provider || !session || !engine || !run.session || !sameSession(run.session, session) ||
      run.status !== 'running' || run.config.launchPending === true || !run.remoteRunDir || ctrl.pluginDisposing || ctrl.abort.signal.aborted) {
    throw new Error('没有可用的运行中训练会话');
  }
  const remote = remoteContext(run.id, Number(run.config.launchAttempt));
  if (remote.remoteRunDir !== run.remoteRunDir) throw new Error('本次训练目录不一致');
  const view = await provider.getOverview({ bypassCache: true });
  const found = view.sessions.filter(s => sameSession(s, session));
  const lock = ctx.runs.getSessionLockOwner?.(computeSessionKey(session));
  const fresh = ctx.runs.getRun(run.id);
  if (ctrl.pluginDisposing || ctrl.abort.signal.aborted || !view.connected || !view.canMutate || !view.sessionsFresh ||
      view.activeAccountId !== session.accountId || found.length !== 1 || found[0]!.status !== 'running' ||
      lock?.ownerRunId !== run.id || fresh?.status !== 'running' || fresh.config.launchPending === true || fresh.remoteRunDir !== remote.remoteRunDir ||
      !fresh.session || !sameSession(fresh.session, session)) throw new Error('会话身份或训练占用已变化，请刷新后再操作');
  return { remote, provider, session, engine };
}

type Delivery = { accepted: true; requestId: string; delivery: 'queued' | 'duplicate' };
interface Pending { digest: string; promise: Promise<Delivery> }

export function controlsFor(ctx: PluginContext, active: Map<string, ActiveRunControl>) {
  const sent = new Map<string, Pending>();
  async function submit(run: RunRecord, ctrl: ActiveRunControl, input: unknown): Promise<Delivery> {
    const cmd = TrainControlCommandSchema.parse(input);
    const { remote, provider, session, engine } = await liveIdentity(ctx, run, ctrl);
    const scriptStop=run.config.mode==='script'&&cmd.kind==='graceful_stop';
    if ((run.config.mode !== 'engine' && !scriptStop) || !engine.buildControlCommandScript) throw new Error('自定义脚本不支持此操作');
    const critical = cmd.kind === 'pause' || cmd.kind === 'graceful_stop';
    const script = engine.buildControlCommandScript(remote, cmd);
    if(scriptStop){
      const latest=checkedRun(ctx,run.id);
      if (latest.status!=='running'||latest.config.launchPending!==false||latest.remoteRunDir!==remote.remoteRunDir||
          latest.config.launchAttempt!==run.config.launchAttempt||!latest.session||!sameSession(latest.session,session)||
          ctrl.pluginDisposing||ctrl.abort.signal.aborted||active.get(run.id)!==ctrl)throw new Error('脚本会话已变化，未发送停止请求');
      if(latest.config.studioScriptStopId && latest.config.studioScriptStopId!==cmd.requestId)throw new Error('脚本已有停止请求');
      // Persist the hold before dispatch. A missing delivery receipt must never arm automatic release.
      const held=ctx.runs.updateRun(run.id,{config:{autoStopOnFinish:false,studioScriptStopId:cmd.requestId}});
      if(held?.status!=='running'||held.remoteRunDir!==remote.remoteRunDir||held.config.launchPending!==false||
          held.config.autoStopOnFinish!==false||held.config.studioScriptStopId!==cmd.requestId||
          !held.session||!sameSession(held.session,session))throw new Error('无法确认脚本停止请求的会话归属');
    }
    const r = await provider.exec(session, script, { timeoutMs: 20000, ignoreCancel: critical,
      signal: critical ? undefined : ctrl.abort.signal });
    const marker = '__STELAXIS_CONTROL__ ';
    const result = r.stdout.split(/\r?\n/).filter(l => l.startsWith(marker));
    if (!r.ok || r.exitCode !== 0 || result.length !== 1) throw new Error('没有取得控制回执，请核对任务状态');
    const ack = record(JSON.parse(result[0]!.slice(marker.length)));
    if (ack.requestId !== cmd.requestId || !['queued', 'duplicate'].includes(String(ack.delivery))) throw new Error('控制回执与请求不一致');
    if (cmd.kind === 'graceful_stop') {
      ctrl.gracefulStopRequested = true;
      ctrl.gracefulStopCommandSent = true;
      ctrl.gracefulStopStep = run.metrics.step;
      ctrl.preGracefulCheckpoints = new Set(run.metrics.lastSyncedCheckpoint ? [run.metrics.lastSyncedCheckpoint.fileName] : []);
    }
    const latest=ctx.runs.getRun(run.id);
    if (critical && latest?.status === 'running' && latest.remoteRunDir===remote.remoteRunDir && latest.session && sameSession(latest.session,session)) {
      ctx.runs.updateRun(run.id, { ...(scriptStop?{config:{studioScriptStopRequested:true}}:{}),
        metrics: { message: cmd.kind === 'pause' ? '等待保存完整状态并暂停' : scriptStop?'已写入停止标记，等待脚本保存并退出':'等待安全保存后停止' } });
    }
    ctrl.wakePoll?.();
    return { accepted: true, requestId: cmd.requestId, delivery: ack.delivery === 'queued' ? 'queued' : 'duplicate' };
  }
  function control(id: string, input: unknown) {
    const cmd = TrainControlCommandSchema.parse(input);
    const ctrl = active.get(id);
    if (!ctrl) throw new Error('此任务未在监控中');
    const run = checkedRun(ctx, id);
    const key = id + '/' + run.config.launchAttempt + '/' + cmd.requestId;
    const digest = createHash('sha256').update(JSON.stringify(cmd)).digest('hex');
    const old = sent.get(key);
    if (old) {
      if (old.digest !== digest) throw new Error('同一操作编号对应了不同内容');
      return old.promise;
    }
    const promise = submit(run, ctrl, cmd).catch(e => { sent.delete(key); throw e; });
    sent.set(key, { digest, promise });
    if (sent.size > 512) sent.delete(sent.keys().next().value!);
    return promise;
  }
  return control;
}

// Restrict a confirmed emergency stop to the current job's detached train process tree.
const forceScript = String.raw`import os,sys,signal,time
from pathlib import Path
root=Path(sys.argv[1])
pidfile=root/"train.pid"
if root.resolve()!=root or pidfile.is_symlink() or (root/"train.exit").exists():raise ValueError()
pid=int(pidfile.read_text().strip())
def entry(n):
    raw=Path("/proc",str(n),"stat").read_text().rsplit(")",1)[1].split()
    return int(raw[1]),raw[19],raw[0]
def check():
    if pid<=1 or os.getpgid(pid)!=pid:raise ValueError()
    cmd=Path("/proc",str(pid),"cmdline").read_bytes().split(b"\0")
    if os.fsencode(root/"_run_train.sh") not in cmd:raise ValueError()
check()
seen={pid:entry(pid)[1]}
for _ in range(32):
    more=False
    for f in Path("/proc").iterdir():
        if not f.name.isdecimal():continue
        n=int(f.name)
        try: parent,born,state=entry(n)
        except OSError:continue
        if parent in seen and n not in seen:
            seen[n]=born
            more=True
    if not more:break
check()
def active(n,start):
    try:
        _,born,state=entry(n)
        return born==start and state!="Z"
    except FileNotFoundError:return False
for n,start in reversed(list(seen.items())):
    if active(n,start):os.kill(n,signal.SIGKILL)
for _ in range(30):
    if not any(active(n,start) for n,start in seen.items()):
        print("STELAXIS_PROCESS_STOPPED")
        break
    time.sleep(.1)
else:raise RuntimeError()
`;

export async function emergencyStop(ctx: PluginContext, id: string, ctrl: ActiveRunControl, confirmed: unknown) {
  if (confirmed !== id) throw new Error('紧急强停需要再次确认当前任务');
  const { provider, remote, session } = await liveIdentity(ctx, checkedRun(ctx, id), ctrl);
  const r = await provider.exec(session, 'python3 -I -B -c ' + shQuote(forceScript) + ' ' + shQuote(remote.remoteRunDir),
    { ignoreCancel: true, timeoutMs: 20000 });
  if (!r.ok || r.exitCode !== 0 || r.stdout.trim() !== 'STELAXIS_PROCESS_STOPPED') throw new Error('未能证实进程已停止，会话仍保留');
  ctrl.cancelled = true;
  ctrl.abort.abort();
  ctrl.wakePoll?.();
}
