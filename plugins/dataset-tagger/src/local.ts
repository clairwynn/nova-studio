import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { z } from 'zod';
import type { Profile } from './settings.js';
import { worker } from './pythonWorker.js';

function assertActive(signal: AbortSignal) {
  if (signal.aborted) throw new Error('本地推理已取消');
}

const output = z.union([
  z.object({ provider: z.enum(['DmlExecutionProvider', 'CUDAExecutionProvider', 'CPUExecutionProvider']) }),
  z.object({ result: z.array(z.string()).max(50000) }),
  z.object({ error: z.string().regex(/^[A-Za-z]+$/).max(80) }),
]);
type Reply = z.infer<typeof output>;
type Pending = { resolve: (output: Reply) => void; reject: (error: Error) => void; cleanup: () => void };

function startWorker(python: string, idleMs = 120_000) {
  if (!python) throw new Error('请选择配好依赖的 Python 环境');
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot','WINDIR','TEMP','TMP','PATH','LOCALAPPDATA','USERPROFILE','LD_LIBRARY_PATH']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = spawn(python, ['-I','-B','-X','utf8','-c',worker], { windowsHide:true, env, stdio:['pipe','pipe','pipe'] });
  let pending: Pending | undefined, stopped = false, stdout = '', stderr = '';
  const diagnostics: string[] = [];
  let idle: ReturnType<typeof setTimeout> | undefined;
  const settled = new Promise<void>(resolve => child.once('close', () => resolve()));
  function captureStderrLine(line: string) {
    // Preserve the last exception classes, omitting paths, environment variables, and payloads.
    const category = /^([A-Za-z]{1,80}(?:Error|Exception))\b/.exec(line.trim())?.[1];
    if (category && diagnostics.at(-1) !== category) diagnostics.push(category);
    if (diagnostics.length > 4) diagnostics.shift();
  }
  function close(message = '本地推理进程已结束') {
    if (stopped) return;
    stopped = true;
    clearTimeout(idle);
    if (stderr) { captureStderrLine(stderr); stderr = ''; }
    pending?.cleanup();
    pending?.reject(new Error([message, ...diagnostics].join(' · ')));
    pending = undefined;
    child.kill();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
  child.once('close', () => close());
  child.on('error', () => close('无法启动 Python'));
  child.stdin.on('error', () => close('本地推理输入已关闭'));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4096);
    const lines = stderr.split('\n');
    stderr = lines.pop() ?? '';
    for (const line of lines) captureStderrLine(line);
  });
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
    if (stdout.length > 16 * 1024 ** 2) return close('本地推理响应过大');
    const end = stdout.indexOf('\n');
    if (end < 0) return;
    if (!pending || stdout.slice(end + 1).trim()) return close('本地推理协议无效');
    const next = pending;
    try {
      const reply = output.parse(JSON.parse(stdout.slice(0, end)));
      stdout = '';
      pending = undefined;
      next.cleanup();
      if ('error' in reply) {
        next.reject(new Error(['本地推理失败', reply.error, ...diagnostics.filter(x => x !== reply.error)].join(' · ')));
      } else {
        next.resolve(reply);
      }
    } catch {
      close('本地推理协议无效');
    }
  });

  return {
    get stopped() { return stopped; },
    settled,
    close,
    idle() {
      clearTimeout(idle);
      if (!stopped) {
        idle = setTimeout(close, idleMs);
        idle.unref();
      }
    },
    async request(input: Record<string, unknown>, signal: AbortSignal) {
      assertActive(signal);
      if (stopped || pending) throw new Error('本地推理进程不可用');
      clearTimeout(idle);
      return new Promise<Reply>((resolve, reject) => {
        const abort = () => close('本地推理已取消');
        const timeout = setTimeout(() => close('本地推理超时'), 120_000);
        timeout.unref();
        signal.addEventListener('abort', abort, { once:true });
        pending = { resolve, reject, cleanup() { clearTimeout(timeout); signal.removeEventListener('abort', abort); } };
        child.stdin.write(JSON.stringify(input) + '\n');
      });
    },
  };
}

function fileIdentity(file: string) {
  const info = statSync(file, { bigint:true });
  if (!info.isFile()) throw new Error('WD14 配置需要普通文件');
  return [file, String(info.ino), String(info.size), String(info.mtimeNs), String(info.ctimeNs)];
}

export function createLocalRuntime(idleMs = 120_000) {
  let current: { key: string; child: ReturnType<typeof startWorker>; provider: string } | undefined;
  let serial: Promise<unknown> = Promise.resolve();
  let stopping = false;
  async function recognize(p: Profile, bytes: Uint8Array, signal: AbortSignal) {
    assertActive(signal);
    if (stopping) throw new Error('本地推理已停止');
    const key = JSON.stringify([p.python, p.onnx, p.csv].map(fileIdentity));
    if (current?.key !== key || current.child.stopped) {
      const old = current;
      current = undefined;
      if (old) { old.child.close(); await old.child.settled; }
      assertActive(signal);
      const child = startWorker(p.python, idleMs);
      try {
        const reply = await child.request({ mode:'load', onnx:p.onnx, csv:p.csv }, signal);
        if (!('provider' in reply)) throw new Error('WD14 未返回推理后端');
        current = { key, child, provider:reply.provider };
      } catch (error) {
        child.close();
        await child.settled;
        throw error;
      }
    }
    const { child, provider } = current;
    try {
      const reply = await child.request({ mode:'wd14', image:Buffer.from(bytes).toString('base64'), threshold:p.threshold }, signal);
      if (!('result' in reply)) throw new Error('WD14 未返回标签');
      return { tags:reply.result, provider };
    } finally {
      if (child.stopped) await child.settled;
      child.idle();
    }
  }
  return {
    recognize(p: Profile, bytes: Uint8Array, signal: AbortSignal) {
      const next = serial.then(() => recognize(p, bytes, signal));
      serial = next.catch(() => {});
      return next;
    },
    async stop() {
      stopping = true;
      current?.child.close();
      await serial;
      const old = current;
      current = undefined;
      if (old) { old.child.close(); await old.child.settled; }
      stopping = false;
    },
  };
}

export async function frames(p:Profile,file:string,range:{start:number;end:number},signal:AbortSignal){
  assertActive(signal);
  const child = startWorker(p.python);
  try {
    const reply = await child.request({mode:'frames',file,...range,interval:p.interval},signal);
    if (!('result' in reply)) throw new Error('视频抽帧未返回结果');
    return reply.result.map(s=>'data:image/jpeg;base64,'+s);
  } finally {
    child.close();
    await child.settled;
  }
}
