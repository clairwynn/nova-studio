import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelDesktopQuit, confirmDesktopQuit, getApiBase, getDesktopQuitRequest, onDesktopQuitRequested, validateDesktopQuitRequest } from '../src/lib/desktopBridge.js';

const desktop = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<boolean | void>>(),
  listener: null as ((event: { payload: unknown }) => void) | null,
  unlisten: vi.fn<() => void>(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: desktop.invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (event: string, listener: (message: { payload: unknown }) => void, options: unknown) => {
    expect(event).toBe('stelaxis://request-quit');
    expect(options).toEqual({ target: { kind: 'WebviewWindow', label: 'main' } });
    desktop.listener = listener;
    return desktop.unlisten;
  },
}));

const first = '1'.repeat(32);
const second = '2'.repeat(32);

describe('native desktop quit authorization bridge', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    desktop.invoke.mockReset().mockResolvedValue(undefined);
    desktop.listener = null;
    desktop.unlisten.mockClear();
  });

  afterEach(async () => {
    await cancelDesktopQuit();
    vi.unstubAllGlobals();
  });

  it('uses only the launch-validated desktop port and fails closed without one', () => {
    expect(() => getApiBase()).toThrow('本机后端端口未通过启动校验');
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {}, __STELAXIS_API_PORT__: 49152 });
    expect(getApiBase()).toBe('http://127.0.0.1:49152');
    vi.stubGlobal('window', {});
    expect(getApiBase()).toBe('');
  });

  it('passes the current native request once and preserves it on a failed IPC attempt', async () => {
    const handler = vi.fn<() => void>();
    const unlisten = await onDesktopQuitRequested(handler);
    await expect(confirmDesktopQuit()).rejects.toThrow('退出请求已失效');
    desktop.listener?.({ payload: 'invalid' });
    expect(handler).not.toHaveBeenCalled();
    desktop.listener?.({ payload: first });
    desktop.listener?.({ payload: second });
    expect(handler).toHaveBeenCalledTimes(2);

    desktop.invoke.mockRejectedValueOnce(new Error('暂时无法退出'));
    await expect(confirmDesktopQuit()).rejects.toThrow('暂时无法退出');
    await confirmDesktopQuit();
    await expect(confirmDesktopQuit()).rejects.toThrow('退出请求已失效');
    expect(desktop.invoke.mock.calls).toEqual([
      ['confirm_quit', { requestId: second }],
      ['confirm_quit', { requestId: second }],
    ]);
    unlisten();
    expect(desktop.unlisten).toHaveBeenCalledOnce();
  });

  it('rejects native expiry and a request replaced during validation', async () => {
    const unlisten = await onDesktopQuitRequested(() => {});
    desktop.listener?.({ payload: first });
    const old = getDesktopQuitRequest();
    desktop.invoke.mockResolvedValueOnce(false);
    await expect(validateDesktopQuitRequest(old)).resolves.toBe(false);
    let finish!: (authorized: boolean) => void;
    const response = new Promise<boolean>((resolve) => { finish = resolve; });
    desktop.invoke.mockReturnValueOnce(response);
    const validating = validateDesktopQuitRequest(old);
    await vi.waitFor(() => expect(desktop.invoke).toHaveBeenCalledTimes(2));
    desktop.listener?.({ payload: second });
    finish(true);
    await expect(validating).resolves.toBe(false);
    desktop.invoke.mockResolvedValueOnce(true);
    await expect(validateDesktopQuitRequest(second)).resolves.toBe(true);
    await cancelDesktopQuit();
    expect(desktop.invoke.mock.calls.at(-1)).toEqual(['cancel_quit', { requestId: second }]);
    unlisten();
  });

  it('keeps the native request across a listener remount', async () => {
    const old = vi.fn();
    const unlisten = await onDesktopQuitRequested(old);
    desktop.listener?.({ payload: first });
    unlisten();
    expect(desktop.invoke).not.toHaveBeenCalled();
    expect(getDesktopQuitRequest()).toBe(first);
    desktop.invoke.mockResolvedValueOnce(true);
    const next = vi.fn();
    const cleanup = await onDesktopQuitRequested(next);
    expect(next).toHaveBeenCalledOnce();
    expect(desktop.invoke).toHaveBeenCalledExactlyOnceWith('validate_quit_request', { requestId: first });
    cleanup();
  });

  it('revokes cancellation and prevents a later local confirmation', async () => {
    const unlisten = await onDesktopQuitRequested(() => {});
    desktop.listener?.({ payload: first });
    await cancelDesktopQuit();
    await expect(confirmDesktopQuit()).rejects.toThrow('退出请求已失效');
    expect(desktop.invoke.mock.calls).toEqual([['cancel_quit', { requestId: first }]]);
    unlisten();
  });
});
