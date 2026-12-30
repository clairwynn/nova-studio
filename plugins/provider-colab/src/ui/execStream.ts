import type { ExecResult, PluginClientHost } from '@stelaxis/plugin-sdk';

export async function readExecStream(opts: {
  host: PluginClientHost; pluginId: string; ticket: string; signal: AbortSignal; onOutput: (chunk: string) => void;
}): Promise<ExecResult> {
  if (opts.host.isPluginActive?.(opts.pluginId) === false) throw new Error('算力插件已停用');
  const response = await fetch(opts.host.apiBase + '/api/plugins/' + encodeURIComponent(opts.pluginId) + '/exec/stream', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    signal: opts.signal, body: JSON.stringify({ ticket: opts.ticket }),
  });
  if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('application/x-ndjson')) {
    const payload: unknown = await response.json().catch(() => null);
    const error = payload && typeof payload === 'object' && 'error' in payload ? payload.error : null;
    throw new Error(typeof error === 'string' ? error : '无法打开命令输出');
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let result: ExecResult | undefined;
  try {
    while (true) {
      const read = await reader.read();
      if (read.done) break;
      const lines = (buffer + read.value).split('\n');
      buffer = lines.pop() ?? '';
      if (buffer.length > 2_000_000) throw new Error('命令输出格式无效');
      for (const line of lines) {
        if (!line) continue;
        const event: unknown = JSON.parse(line);
        if (!event || typeof event !== 'object' || !('type' in event)) continue;
        if (event.type === 'output' && 'chunk' in event && typeof event.chunk === 'string') opts.onOutput(event.chunk);
        if (event.type === 'result' && 'ok' in event && typeof event.ok === 'boolean') {
          result = {
            ok: event.ok, exitCode: 'exitCode' in event && typeof event.exitCode === 'number' ? event.exitCode : null,
            stdout: 'stdout' in event && typeof event.stdout === 'string' ? event.stdout : '',
            stderr: 'stderr' in event && typeof event.stderr === 'string' ? event.stderr : '',
            error: 'error' in event && typeof event.error === 'string' ? event.error : undefined,
          };
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (!result) throw new Error('命令输出连接中断');
  return result;
}
