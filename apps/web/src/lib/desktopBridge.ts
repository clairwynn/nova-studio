declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    readonly __STELAXIS_API_PORT__?: number;
  }
}

export function isTauriDesktop(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function getApiBase(): string {
  if (isTauriDesktop()) {
    const port = window.__STELAXIS_API_PORT__;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('本机后端端口未通过启动校验');
    }
    return `http://127.0.0.1:${port}`;
  }
  return '';
}

export async function reportDesktopFirstPaint(): Promise<void> {
  if (!isTauriDesktop()) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('desktop_first_paint');
}

export async function minimizeWindow(): Promise<void> {
  if (!isTauriDesktop()) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().minimize();
}

export async function toggleMaximizeWindow(): Promise<void> {
  if (!isTauriDesktop()) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().toggleMaximize();
}

export async function closeOrHideWindow(): Promise<void> {
  if (!isTauriDesktop()) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().close();
}

export async function setCloseToTray(enabled: boolean): Promise<void> {
  if (!isTauriDesktop()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('set_close_to_tray', { enabled });
  } catch {
    // ignore
  }
}

let quitListener: symbol | undefined;
let pendingQuitRequest: string | null = null;
type QuitPrompt = (resume: () => void) => boolean;
let quitPrompt: QuitPrompt | undefined;
export function registerQuitPrompt(fn: QuitPrompt) {
  quitPrompt = fn;
  return () => { if (quitPrompt === fn) quitPrompt = undefined; };
}

export function getDesktopQuitRequest(): string | null {
  return pendingQuitRequest;
}

export async function validateDesktopQuitRequest(requestId: string | null): Promise<boolean> {
  if (!isTauriDesktop() || !requestId || requestId !== pendingQuitRequest) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return requestId === pendingQuitRequest
      && await invoke<boolean>('validate_quit_request', { requestId })
      && requestId === pendingQuitRequest;
  } catch {
    return false;
  }
}

export async function confirmDesktopQuit(): Promise<void> {
  if (!isTauriDesktop()) return;
  const requestId = pendingQuitRequest;
  if (!requestId) throw new Error('退出请求已失效，请重新发起');
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('confirm_quit', { requestId });
  if (pendingQuitRequest === requestId) pendingQuitRequest = null;
}

export async function cancelDesktopQuit(): Promise<void> {
  const requestId = pendingQuitRequest;
  pendingQuitRequest = null;
  if (!isTauriDesktop() || !requestId) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('cancel_quit', { requestId });
  } catch {
    // The local request is already cleared, and the native request expires.
  }
}

export async function onDesktopQuitRequested(handler: () => void): Promise<() => void> {
  if (!isTauriDesktop()) return () => {};
  const owner = Symbol();
  quitListener = owner;
  const dispatch = (payload: string) => {
    if (quitListener !== owner) return;
    if (!quitPrompt?.(() => {
      if (quitListener === owner && pendingQuitRequest === payload) handler();
    })) handler();
  };
  const { listen } = await import('@tauri-apps/api/event');
  const unlisten = await listen<string>('stelaxis://request-quit', ({ payload }) => {
    if (quitListener !== owner || typeof payload !== 'string' || !/^[0-9a-f]{32}$/.test(payload)) return;
    pendingQuitRequest = payload;
    dispatch(payload);
  }, { target: { kind: 'WebviewWindow', label: 'main' } });
  // A remount can resume an already issued native request. Native authorization
  // still gates confirmation, and explicit cancel or expiry clears the request.
  const pending = pendingQuitRequest;
  if (pending && await validateDesktopQuitRequest(pending) && quitListener === owner) dispatch(pending);
  return () => {
    unlisten();
    if (quitListener === owner) quitListener = undefined;
  };
}

export async function pickDirectory(title = '选择文件夹'): Promise<string | null> {
  if (isTauriDesktop()) {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({ directory: true, multiple: false, title });
    return typeof selected === 'string' ? selected : null;
  }
  const manual = window.prompt(`${title}（浏览器调试模式请直接粘贴完整本机路径）：`);
  return manual?.trim() || null;
}

export async function pickFile(opts?: { title?: string; extensions?: string[] }): Promise<string | null> {
  if (isTauriDesktop()) {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      directory: false,
      multiple: false,
      title: opts?.title ?? '选择文件',
      filters: opts?.extensions?.length
        ? [{ name: '支持的文件', extensions: opts.extensions }]
        : undefined,
    });
    return typeof selected === 'string' ? selected : null;
  }
  const manual = window.prompt(`${opts?.title ?? '选择文件'}（浏览器调试模式请粘贴完整路径）：`);
  return manual?.trim() || null;
}

export async function openExternalUrl(url: string): Promise<void> {
  const trimmed = (url || '').trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error('仅允许打开 http:// 或 https:// 外部链接');
  }
  if (isTauriDesktop()) {
    const { open } = await import('@tauri-apps/plugin-shell');
    await open(trimmed);
    return;
  }
  window.open(trimmed, '_blank', 'noopener,noreferrer');
}

const noticeKey = 'stelaxis.background-notifications';

export function backgroundNotificationsEnabled() {
  try { return isTauriDesktop() && window.localStorage.getItem(noticeKey) === 'on'; }
  catch { return false; }
}

export async function setBackgroundNotifications(enabled: boolean) {
  if (!isTauriDesktop()) return false;
  if (enabled) {
    const mod = await import('@tauri-apps/plugin-notification');
    if (!await mod.isPermissionGranted() && await mod.requestPermission() !== 'granted') return false;
  }
  try { window.localStorage.setItem(noticeKey, enabled ? 'on' : 'off'); }
  catch { return false; }
  return true;
}

export async function sendDesktopNotification(title: string, body?: string): Promise<void> {
  const background = () => typeof document !== 'undefined' && (document.hidden || !document.hasFocus());
  if (!backgroundNotificationsEnabled() || !background()) return;
  try {
    const mod = await import('@tauri-apps/plugin-notification');
    if (await mod.isPermissionGranted() && backgroundNotificationsEnabled() && background()) {
      mod.sendNotification({ title, body });
    }
  } catch {
    // In-app notifications remain available even if the OS denies permission.
  }
}
