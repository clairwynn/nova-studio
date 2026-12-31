import path from 'node:path';
import type {
  ComputeProvider, ComputeSession, PluginContext, RemoteTrainContext, RunRecord, TrainingEngine, TrainTelemetryEventV3,
} from '@stelaxis/plugin-sdk';
import type { ActiveRunControl } from '../monitor.js';
import { updateTrainingCurve } from '../trainingCurve.js';
import { readTrainingSecrets, redactManifestText } from '../manifestRedaction.js';
import { downloadAndRegisterSample } from '../monitorSamples.js';
import { appendPartialLine, buildPollScript, sleepAbortableOrWake } from '../monitorPolling.js';
import { retireOld } from './retention.js';
import { syncCheckpoint } from './checkpoints.js';
import { rememberScriptWeight } from './scriptArtifacts.js';
import { record, text } from './compute.js';

export interface Watch {
  ctx: PluginContext; id: string; ctrl: ActiveRunControl; provider: ComputeProvider; engine: TrainingEngine;
  session: ComputeSession; remote: RemoteTrainContext; script: boolean;
}

export class ConnectionLost extends Error {}

function pollRow(stdout: string, offset: number) {
  const head = 'STELAXIS_POLL:';
  const raw = stdout.split(/\r?\n/).findLast(l => l.startsWith(head));
  if (!raw) throw new Error('缺少进程回执');
  const row = record(JSON.parse(raw.slice(head.length)));
  const { chunk, offset: next, size, alive, rc, partial } = row;
  if (typeof chunk !== 'string' || chunk.length > 65536 || typeof next !== 'number' || !Number.isSafeInteger(next)
      || next < offset || typeof size !== 'number' || !Number.isSafeInteger(size) || next > size ||
      typeof alive !== 'boolean' || !(rc === null || typeof rc === 'number' && Number.isSafeInteger(rc)) ||
      (!!chunk && next === offset) || (!chunk && next !== offset)) throw new Error('日志游标或进程状态不一致');
  return { chunk, next, size, alive, rc, partial: partial === true };
}

function artifact(remote: RemoteTrainContext, filename: string) {
  const root = remote.remoteOutputDir;
  const file = filename.startsWith('/output/') ? root + filename.slice(7) : filename;
  if (!file.startsWith(root + '/') || path.posix.normalize(file) !== file || /[\x00-\x1f\\]/.test(file)) {
    throw new Error('遥测路径不属于当前训练目录');
  }
  return file;
}

function parser(w: Watch, current: RunRecord) {
  const cfg = record(record(current.config.extraConfig).stelaxisV3);
  const script = record(cfg.scriptMode);
  const parse = w.engine.createTelemetryParser?.(w.script ? {
    stepRegex: text(script.stepRegex), lossRegex: text(script.lossRegex),
  } : undefined);
  return parse ?? w.engine.parseTelemetryLine!.bind(w.engine);
}

function validateExit(run: RunRecord, script: boolean, rc: number) {
  const { telemetry: last, verifiedHandoff: handoff, lastSyncedCheckpoint: sync } = run.metrics;
  if (!last?.checkpointPath || !last.checkpointSha256 || last.status === 'failed') throw new Error('缺少终步权重回执');
  if (script) {
    if (rc !== 0) throw new Error('训练脚本未正常结束');
    if(last.status==='stopped'){
      const ack=last.controlAck;
      if(run.config.autoStopOnFinish!==false||!run.config.studioScriptStopId||
          ack?.kind!=='graceful_stop'||ack.status!=='applied'||ack.requestId!==run.config.studioScriptStopId||
          last.requestId!==ack.requestId)throw new Error('脚本停止回执与当前请求不一致，已保留原会话');
      return 'stopped';
    }
    return 'completed';
  }
  if (!handoff?.step || !sync || sync.runId !== run.id || sync.remotePath !== last.checkpointPath ||
      sync.sha256 !== last.checkpointSha256 || handoff.step !== last.step || handoff.step !== run.metrics.step ||
      handoff.weights.sha256 !== last.checkpointSha256 || handoff.state?.manifestSha256 !== last.stateManifestSha256 ||
      run.metrics.lossHistory?.at(-1)?.step !== last.step || typeof run.metrics.loss !== 'number' || !Number.isFinite(run.metrics.loss)) {
    throw new Error('终步回执与最近一次已核实的训练产物不匹配');
  }
  if (rc === 75 && last.status === 'paused' && last.paused && handoff.state) return 'paused';
  if (rc === 0 && last.status === 'stopped' && handoff.state) return 'stopped';
  if (rc === 0 && last.status === 'completed' && last.step === last.totalSteps) return 'completed';
  throw new Error('进程退出码、实际步数和训练器回执不一致');
}

type ControlReceipt=NonNullable<TrainTelemetryEventV3['controlAck']>;
const receiptRank=(status:ControlReceipt['status'])=>status==='applied'?3:
  status==='duplicate'||status==='unconfirmed'?1:2;
export function mergeControlReceipt(known:ControlReceipt[],next:ControlReceipt){
  const existing=next.requestId?known.find(item=>item.requestId===next.requestId):undefined;
  if(existing&&receiptRank(existing.status)>receiptRank(next.status))return known;
  return [...known.filter(item=>!next.requestId||item.requestId!==next.requestId),next].slice(-64);
}

export async function onEvent(w: Watch, event: TrainTelemetryEventV3) {
  const { ctx, id, ctrl, session, provider, engine, remote } = w;
  const signal = ctrl.abort.signal;
  const current = ctx.runs.getRun(id)!;
  const metrics = current.metrics;
  const late=event.step!==undefined&&event.step<(metrics.step??0);
  if(!late){
    if(event.checkpointPath)event.checkpointPath=artifact(remote,event.checkpointPath);
    if(event.statePath)event.statePath=artifact(remote,event.statePath);
    if(event.samplePath)event.samplePath=artifact(remote,event.samplePath);
  }
  const diag = engine.trainingDiagnostic?.(event);
  const patch: RunRecord['metrics'] & { patchedParams?: Record<string, unknown> } = {};
  if(event.controlAck)patch.controls=mergeControlReceipt(metrics.controls??[],event.controlAck);
  if (event.controlAck || event.paramPatched) ctrl.wakePoll?.();
  if (event.paramPatched) {
    patch.patchedParams = { ...record((metrics as RunRecord['metrics'] & { patchedParams?: unknown }).patchedParams), ...event.paramPatched };
    ctx.events.emit({type:'train.param.patched',runId:id,patch:event.paramPatched,appliedAtStep:event.step});
  }
  if (event.alert) {
    if (diag) patch.diagnostics = { code: diag.code, fact: diag.fact };
    ctx.events.emit({type:'train.health.alert',runId:id,step:event.step??0,code:event.alert,
      fact:diag?.fact??'训练器报告异常'});
  }
  if(late){
    if(patch.controls||patch.patchedParams||patch.diagnostics)ctx.runs.updateRun(id,{metrics:patch});
    return;
  }
  if (diag) patch.diagnostics = { code: diag.code, fact: diag.fact };
  if (event.step !== undefined) patch.step = event.step;
  if (event.totalSteps !== undefined) patch.totalSteps = event.totalSteps;
  if (event.loss !== undefined) patch.loss = event.loss;
  if (event.speedText !== undefined) patch.speedText = event.speedText;
  if (event.resumed && event.step) ctx.events.emit({ type: 'train.resumed', runId: id, fromStep: event.step });
  if (event.loss !== undefined && event.step !== undefined) {
    if (metrics.lossHistory?.at(-1)?.step !== event.step || metrics.lossHistory.at(-1)?.loss !== event.loss) {
      ctx.runs.appendLog(id, 'metric', '步数 ' + event.step + ' · Loss ' + event.loss.toPrecision(6),
        { step: event.step, loss: event.loss });
    }
    const seconds = event.speedText?.match(/^(\d+(?:\.\d+)?)\s*(s\/it|it\/s)$/);
    const rate = seconds ? Number(seconds[1]) : undefined;
    const secondsPerStep = seconds?.[2]==='it/s' ? rate ? 1/rate : undefined : rate;
    const point={step:event.step,loss:event.loss,validationLoss:event.validationLoss,ts:Date.now(),
      lr:event.lr,lrMap:event.lrMap,vramUsedGb:event.vramUsedGb,gpuUtilPct:event.gpuUtilPct,gradNorm:event.gradNorm,secondsPerStep};
    patch.lossHistory=[...(metrics.lossHistory??[]).filter(p=>p.step!==event.step),point].slice(-200);
    Object.assign(patch,updateTrainingCurve(metrics,point));
  }
  const merged = { ...metrics.telemetry, ...event };
  if (event.checkpointPath) {
    if(w.script){
      try{
        const receipts=rememberScriptWeight(current,event);
        if(receipts)Object.assign(patch,{scriptWeightReceipts:receipts});
      }catch{
        Object.assign(patch,{scriptWeightReceiptError:true});
      }
    }
    merged.adapterManifestSha256 = event.adapterManifestSha256;
    merged.statePath = event.statePath;
    merged.stateManifestSha256 = event.stateManifestSha256;
    if (merged.checkpointPath !== metrics.telemetry?.checkpointPath) merged.status = event.status;
  }
  if (event.status && !event.checkpointPath) merged.checkpointSha256 = undefined;
  patch.telemetry = merged;
  if (event.checkpointPath && event.checkpointSha256 && event.step && !w.script) {
    try {
      const copy = await syncCheckpoint(ctx, id, provider, session, remote.remoteOutputDir, event, signal);
      await retireOld(w, event, copy);
    } catch (e) {
      if (signal.aborted || event.status) throw e;
      ctx.runs.appendLog(id, 'warn', '本次断点未同步，仍保留远端原件与上一个已经核对的副本');
    }
  }
  if (event.samplePath) {
    const r = await downloadAndRegisterSample({ ctx, provider, session, runId: id, signal, remotePath: event.samplePath,
      step: event.step ?? metrics.step ?? 0, dedupeSet: ctrl.sampleDedupeSet ??= new Set() });
    if (!r.ok) ctx.runs.appendLog(id, 'warn', '预览暂未回传，交付时将复核');

  }
  signal.throwIfAborted();
  ctx.runs.updateRun(id, { metrics: patch });
}

export async function observe(w: Watch) {
  const { ctx, id, ctrl, provider, session, remote } = w;
  const initial = ctx.runs.getRun(id)!;
  const parse = parser(w, initial);
  const signal = ctrl.abort.signal;
  const secrets = readTrainingSecrets(ctx);
  const log = (line: string) => {
    if (line.trim()) ctx.runs.appendLog(id, 'info', redactManifestText(line, secrets).slice(0, 4096));
  };
  let offset = initial.logOffset, pending = '', missed = 0, noProcess = 0;
  const delay = (ms: number) => sleepAbortableOrWake(ms, signal, wake => { ctrl.wakePoll = wake; });
  for (;;) {
    signal.throwIfAborted();
    let row: ReturnType<typeof pollRow>;
    try {
      const r = await provider.exec(session, buildPollScript(remote.remoteRunDir, offset), { signal, timeoutMs: 45000 });
      signal.throwIfAborted();
      if (!r.ok || r.exitCode !== 0) throw new Error('未能读取训练日志');
      row = pollRow(r.stdout, offset);
      missed = 0;
    } catch {
      signal.throwIfAborted();
      if (++missed > 5) throw new ConnectionLost('训练连接中断，已保留会话和最近的已验证断点');
      ctx.runs.updateRun(id, { metrics: { message: '正在恢复训练连接 · ' + missed + ' / 5' } });
      await delay([1000, 2000, 5000, 10000, 15000][missed - 1]!);
      continue;
    }
    if (row.partial) pending = appendPartialLine(pending, row.chunk, log);
    else {
      const block = pending + row.chunk;
      pending = '';
      for (const line of block.split(/\r\n?|\n/)) {
        signal.throwIfAborted();
        if (!line.trim()) continue;
        const event = parse(line);
        if (event) await onEvent(w, event);
        else if (!line.trimStart().startsWith('__STELAXIS_TELEMETRY__')) log(line);
      }
      if (row.next !== offset) ctx.runs.updateRun(id, { logOffset: row.next, metrics: { message: '训练中' } });
    }
    const advanced = row.next > offset;
    offset = row.next;
    if (advanced && offset < row.size) continue;
    if (row.rc !== null && offset === row.size && !pending) return validateExit(ctx.runs.getRun(id)!, w.script, row.rc);
    if (!row.alive && row.rc === null && ++noProcess > 2) throw new Error('训练进程已结束，未取得退出回执');
    if (row.alive) noProcess = 0;
    await delay(row.alive ? 2500 : 800);
  }
}
