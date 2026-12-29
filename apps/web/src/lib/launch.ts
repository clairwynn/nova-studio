import { apiFetch } from './api.js';
import { isTauriDesktop } from './desktopBridge.js';

export function finishLaunch(): void {
  // The native bootstrap already authenticated the sidecar. App signals first paint.
  if (isTauriDesktop()) return;
  const screen = document.getElementById('launch');
  const root = document.getElementById('root');
  const retry = screen?.querySelector('button');
  if (!screen || !root || !retry) return;
  let running = false;
  const ready = async () => {
    if (running) return;
    running = true;
    retry.hidden = true;
    const pauses = [0, 150, 300, 600, 1000];
    for (const pause of pauses) {
      if (pause) await new Promise<void>(finish => window.setTimeout(finish, pause));
      if (!screen.isConnected) return;
      try {
        const result = await apiFetch<{ ok: boolean }>('/api/core/health', { signal: AbortSignal.timeout(1500) });
        if (!result.ok) continue;
        screen.dataset.ready = 'true';
        root.inert = false;
        window.setTimeout(() => screen.remove(), matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 160);
        return;
      } catch { /* The server can still be starting. */ }
    }
    running = false;
    retry.hidden = false;
    retry.focus();
  };
  retry.onclick = () => void ready();
  void ready();
}
