import { apiFetch } from './api.js';
import { isTauriDesktop } from './desktopBridge.js';

export function finishLaunch(): void {
  // The native bootstrap already authenticated the sidecar. App signals first paint.
  if (isTauriDesktop()) return;
  const screen = document.getElementById('launch');
  const root = document.getElementById('root');
  const retry = screen?.querySelector('button');
  if (!screen || !root || !retry) return;
  let stage = screen.querySelector<HTMLElement>('[data-launch-stage]');
  if (!stage) {
    stage = document.createElement('p');
    stage.dataset.launchStage = '';
    stage.style.cssText = 'margin:8px 0 0;font-size:13px;opacity:.72';
    screen.insertBefore(stage, retry);
  }
  let running = false;
  const ready = async () => {
    if (running) return;
    running = true;
    retry.hidden = true;
    stage.textContent = '正在连接本机服务…';
    const deadline = performance.now() + 12_000;
    let pause = 0;
    let attempt = 0;
    while (performance.now() < deadline) {
      if (pause) await new Promise<void>(finish => window.setTimeout(finish, Math.min(pause, deadline - performance.now())));
      pause = Math.min(pause ? pause * 2 : 150, 1000);
      attempt += 1;
      if (!screen.isConnected) return;
      if (attempt > 1) stage.textContent = '正在等待本机服务就绪…';
      try {
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) break;
        const result = await apiFetch<{ ok: boolean }>('/api/core/health', { signal: AbortSignal.timeout(Math.min(remaining, 1500)) });
        if (!screen.isConnected || !root.isConnected) return;
        if (!result.ok) continue;
        stage.textContent = '本机服务已就绪';
        screen.dataset.ready = 'true';
        root.inert = false;
        window.setTimeout(() => screen.remove(), matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 160);
        return;
      } catch { /* The server can still be starting. */ }
    }
    if (!screen.isConnected || !root.isConnected) return;
    running = false;
    stage.textContent = '暂未连接到本机服务';
    retry.hidden = false;
    retry.focus();
  };
  retry.onclick = () => void ready();
  void ready();
}
