import { getApiBase } from './desktopBridge.js';

export async function apiFetch<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const url = `${getApiBase()}${path}`;
  const hasBody = init?.body !== undefined && init?.body !== null;
  const isFormOrBinary =
    init?.body instanceof FormData ||
    init?.body instanceof Blob ||
    init?.body instanceof ArrayBuffer ||
    init?.body instanceof Uint8Array;
  const headers = new Headers(init?.headers);
  if (hasBody && !isFormOrBinary && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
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
    const errObj = data as { error?: string | { message?: string }; message?: string } | null;
    const msg =
      typeof errObj?.error === 'string'
        ? errObj.error
        : typeof errObj?.error === 'object' && errObj.error !== null && typeof errObj.error.message === 'string'
          ? errObj.error.message
          : typeof errObj?.message === 'string'
            ? errObj.message
            : `请求失败（HTTP ${res.status}）`;
    throw new Error(msg);
  }
  return data as T;
}
