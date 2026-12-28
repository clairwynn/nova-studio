import type { ComputeProvider, ComputeSession, PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import { record, sameSession } from './compute.js';

const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

export function openMeter(run: RunRecord, session: ComputeSession, live?: ComputeSession) {
  const initial = live && sameSession(live,session) ? live.estimatedSpendCu : session.reused === false ? 0 : undefined;
  const prior = run.metrics.estimatedRunCu;
  return { usageStart:{ value: valid(initial) ? initial : null, previous: valid(prior) ? prior :
    run.config.usageStart ? null : 0, attempt: run.config.launchAttempt } };
}

export async function closeMeter(ctx: PluginContext, run: RunRecord, provider: ComputeProvider) {
  const meter = record(run.config.usageStart);
  if (!run.session || meter.attempt !== run.config.launchAttempt || !valid(meter.value) || !valid(meter.previous)) return;
  const view = await provider.getOverview({bypassCache:true}).catch(()=>null);
  if (!view?.connected || !view.sessionsFresh || view.activeAccountId !== run.session.accountId) return;
  const matches = view.sessions.filter(s=>sameSession(s,run.session!));
  const reading = matches.length===1 ? matches[0]!.estimatedSpendCu : undefined;
  const current = ctx.runs.getRun(run.id);
  if (!valid(reading) || reading < meter.value || !current || current.config.launchAttempt !== meter.attempt ||
      !current.session || !sameSession(current.session,run.session)) return;
  const estimatedRunCu = Number((meter.previous+reading-meter.value).toFixed(4));
  ctx.runs.updateRun(run.id,{metrics:{estimatedRunCu}});
}
