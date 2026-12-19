import { getApiBase } from './desktopBridge.js';

export async function apiFetch<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const url = `${getApiBase()}${path}`;
  const isFormOrBinary = init?.body instanceof Blob || init?.body instanceof ArrayBuffer || init?.body instanceof Uint8Array;
  const headers: Record<string, string> = {
    ...(isFormOrBinary ? {} : { 'Content-Type': 'application/json' }),
    ...((init?.headers as Record<string, string>) ?? {}),
  };
  const res = await fetch(url, { ...init, headers });
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  if (!res.ok) {
    const errObj = data as { error?: string; message?: string } | null;
    throw new Error(errObj?.error || errObj?.message || `请求失败（HTTP ${res.status}）`);
  }
  return data as T;
}
