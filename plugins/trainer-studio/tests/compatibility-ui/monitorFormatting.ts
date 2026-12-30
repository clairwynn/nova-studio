export function parseSpeedSecPerIter(speedText?: string): number | null {
  if (typeof speedText !== 'string' || !speedText.trim()) return null;
  const s = speedText.match(/([0-9]+(?:\.[0-9]+)?)\s*s\s*\/\s*it/i);
  if (s) { const v = Number(s[1]); return Number.isFinite(v) && v > 0 ? v : null; }
  const it = speedText.match(/([0-9]+(?:\.[0-9]+)?)\s*it\s*\/\s*s/i);
  return it && Number.isFinite(Number(it[1])) && Number(it[1]) > 0 ? 1 / Number(it[1]) : null;
}
export function formatEtaShort(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `${Math.max(1, Math.ceil(seconds))}s`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return m > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${h}h`;
}
export function computeRemainingSeconds(step?: number, totalSteps?: number, speedText?: string): number | null {
  if (typeof step !== 'number' || typeof totalSteps !== 'number' || !Number.isFinite(step) || !Number.isFinite(totalSteps) || totalSteps <= 0 || step >= totalSteps) return null;
  const sec = parseSpeedSecPerIter(speedText); return sec ? (totalSteps - Math.max(0, step)) * sec : null;
}
export const formatStepMetric = (step?: number, totalSteps?: number): string => {
  const s = typeof step === 'number' && Number.isFinite(step) ? Math.max(0, Math.round(step)) : null;
  const t = typeof totalSteps === 'number' && Number.isFinite(totalSteps) && totalSteps > 0 ? Math.round(totalSteps) : null;
  return t !== null ? `${s ?? 0} / ${t}` : s !== null ? `${s}` : '--';
};
export const formatLossMetric = (loss?: number): string => (typeof loss === 'number' && Number.isFinite(loss) ? loss.toFixed(4) : '--');
export function formatSpeedMetric(speedText?: string, step?: number, totalSteps?: number): { primary: string; etaText: string; combined: string } {
  const primary = typeof speedText === 'string' && speedText.trim() ? speedText.trim() : '--';
  const rem = computeRemainingSeconds(step, totalSteps, speedText), etaText = rem !== null ? `剩 ${formatEtaShort(rem)}` : '';
  return { primary, etaText, combined: primary !== '--' && etaText ? `${primary} · ${etaText}` : primary };
}
