import { getApiBase } from './desktopBridge.js';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly payload?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function apiFetch<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const url = `${getApiBase()}${path}`;
  const hasBody = init?.body !== undefined && init?.body !== null && init?.body !== '';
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
    const errObj = data as {
      code?: string;
      error?: string | { code?: string; message?: string };
      message?: string;
    } | null;
    const msg =
      typeof errObj?.error === 'string'
        ? errObj.error
        : typeof errObj?.error === 'object' && errObj.error !== null && typeof errObj.error.message === 'string'
          ? errObj.error.message
          : typeof errObj?.message === 'string'
            ? errObj.message
            : `请求失败（HTTP ${res.status}）`;
    const code =
      typeof errObj?.code === 'string'
        ? errObj.code
        : typeof errObj?.error === 'object' && errObj.error !== null && typeof errObj.error.code === 'string'
          ? errObj.error.code
          : undefined;
    throw new ApiError(msg, res.status, code, data);
  }
  return data as T;
}

export async function downloadPluginDiagnostics(id: string): Promise<void> {
  const report = await apiFetch<unknown>(`/api/core/plugins/${encodeURIComponent(id)}/diagnostics-export`);
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2) + '\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `stelaxis-${id}-diagnostics.json`;
  try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
}
