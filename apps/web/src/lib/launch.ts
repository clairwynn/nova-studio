import { apiFetch } from './api.js';

export function finishLaunch(): void {
  const screen = document.getElementById('launch');
  const root = document.getElementById('root');
  const retry = screen?.querySelector('button');
  if (!screen || !root || !retry) return;
  const ready = async () => {
    retry.hidden = true;
    try {
      const result = await apiFetch<{ ok: boolean }>('/api/core/health', { signal: AbortSignal.timeout(12000) });
      if (!result.ok) throw new Error('not ready');
    } catch {
      retry.hidden = false;
      retry.focus();
      return;
    }
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const begun = screen.getAnimations({ subtree: true }).find(a => a instanceof CSSAnimation && a.animationName === 'reveal-orbit');
    const elapsed = Number(begun?.currentTime ?? performance.now());
    window.setTimeout(() => {
      screen.dataset.ready = 'true';
      root.inert = false;
      window.setTimeout(() => screen.remove(), reduced ? 110 : 220);
    }, reduced ? 0 : Math.max(0, 1100 - elapsed));
  };
  retry.onclick = () => void ready();
  void ready();
}