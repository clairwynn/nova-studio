import type { RunRecord } from '@stelaxis/plugin-sdk';
import type { Hardware } from './state.js';

// A matching row is a reason to send the user back to the monitor. The server
// must still independently verify the physical identity before resuming.
export function resumeRoute(run:RunRecord|undefined, providerId:string, view?:Hardware) {
  if (!run || run.status!=='paused' || run.config.launchPending || run.providerId!==providerId) return 'check';
  const prior=run.session;
  if (!prior || prior.status==='stopped') return 'select';
  if (!view?.usable || !prior.accountId || view.accountId!==prior.accountId) return 'check';
  const matches=view.sessions.filter(row=>row.id===prior.id || row.name===prior.name);
  if (!matches.length) return 'select';
  return matches.length===1 && matches[0]?.id===prior.id && matches[0].name===prior.name &&
    matches[0].hardware===prior.hardware ? 'monitor' : 'check';
}
