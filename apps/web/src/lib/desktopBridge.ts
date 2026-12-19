declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

export function isTauriDesktop(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function getApiBase(): string {
  if (isTauriDesktop()) {
    return 'http://127.0.0.1:8675';
  }
  return '';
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
  // Hide to system tray so active cloud runs stay monitored in the background
  await getCurrentWindow().hide();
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
  if (isTauriDesktop()) {
    const { open } = await import('@tauri-apps/plugin-shell');
    await open(url);
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function sendDesktopNotification(title: string, body?: string): Promise<void> {
  if (!isTauriDesktop()) return;
  try {
    const mod = await import('@tauri-apps/plugin-notification');
    let granted = await mod.isPermissionGranted();
    if (!granted) {
      granted = (await mod.requestPermission()) === 'granted';
    }
    if (granted) {
      mod.sendNotification({ title, body });
    }
  } catch {
    // ignore notification errors
  }
}
