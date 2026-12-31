import { spawn } from 'node:child_process';
import path from 'node:path';
import { z } from 'zod';
import { parseTrainConfig } from '../config/index.js';
import { PackError } from '../packs/packSecurity.js';
import { SCRIPT_REDACTION } from '../runtime/scriptTelemetry.js';
import { WINDOWS_HOOK_SANDBOX } from './windowsSandbox.js';
import { approvalDigest, executionReview, type ExecutionApprovals } from './executionApprovals.js';
import { HOOK_PROCESS } from './hookProcess.js';
import { HOOK_RUNNER } from './hookRunner.js';

const request = z.object({
  config: z.unknown(), sha256: approvalDigest, hookIndex: z.number().int().min(0).max(1023),
  mode: z.enum(['syntax', 'sandbox']).default('syntax'),
}).strict();
const reply = z.object({
  code: z.number().int(), stdout: z.string().max(4096), stderr: z.string().max(4096),
  elapsedMs: z.number().int().nonnegative(),
}).strict();
const prefix = '__STELAXIS_HOOK_TEST__ ';

export interface HookTestPort {
  isolatedExecution: boolean;
  run(program: string, input: string, signal: AbortSignal, authorize?: () => void): Promise<string>;
}

const driver = String.raw`def syntax_command(hook, place):
    file = place / {"python":"hook.py", "bash":"hook.sh", "powershell":"hook.ps1"}[hook["language"]]
    file.write_text(hook["script"], encoding="utf-8")
    env = clean_environment()
    if hook["language"] == "python":
        code = "import sys; compile(open(sys.argv[1], 'rb').read(), 'hook.py', 'exec')"
        return [sys.executable, "-I", "-B", "-S", "-c", code, str(file)], env
    if hook["language"] == "bash":
        return [bash_path(), "--noprofile", "--norc", "-n", str(file)], env
    executable = powershell_path()
    if not executable:
        raise OSError("PowerShell is not installed")
    env["STELAXIS_DRY_SCRIPT"] = str(file)
    expr = "$t=$null; $e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile($env:STELAXIS_DRY_SCRIPT,[ref]$t,[ref]$e); if ($e.Count) { $e | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }"
    return [executable, "-NoProfile", "-NonInteractive", "-Command", expr], env

def interrupt(sig, frame):
    cancelled.set()

signal.signal(signal.SIGTERM, interrupt)
signal.signal(signal.SIGINT, interrupt)
payload = json.loads(sys.stdin.buffer.readline())
hook = payload["hook"]
settings = {"runId":"isolated-hook-test"}
hook["timeoutSec"] = min(hook["timeoutSec"], 15)
secret_values = {value for key,value in os.environ.items() if len(value) >= 4 and
                 re.search(r"KEY|TOKEN|SECRET|PASSWORD|COOKIE|CREDENTIAL|AUTH", key, re.I)}
with tempfile.TemporaryDirectory(prefix="stelaxis-hook-test-") as place:
    root = Path(place)
    output = root / "output"
    output.mkdir()
    try:
        if payload["mode"] == "syntax":
            args, env = syntax_command(hook, root)
            result = capture_process(args, root, env, hook["timeoutSec"], cancelled)
        else:
            sample = {"loss":0.25,"lr":0.0001,"gradNorm":0.1,"vramUsedGb":0,"artifacts":[],"status":"completed"}
            capture_process = restricted_process
            result = execute_hook(hook, hook_event(hook["stage"], 20, sample))
    except (OSError, subprocess.SubprocessError) as exc:
        result = 126, "", "Isolated interpreter unavailable: " + type(exc).__name__, 0
    code, stdout, stderr, elapsed = result
    def clean(text):
        for folder, marker in ((root,"[sandbox]"), (sys.base_prefix,"[interpreter]")):
            text = text.replace(str(folder).replace("\\","\\\\"), marker).replace(str(folder), marker)
        text = re.sub(r"(?i)[a-z]:[\\/]+users[\\/]+[^\\/\r\n]+", "[profile]", text)
        return "\n".join(visible_line(line) for line in text.splitlines())[-4096:]
    print("__STELAXIS_HOOK_TEST__ " + json.dumps(
        {"code":code,"stdout":clean(stdout),"stderr":clean(stderr),"elapsedMs":elapsed}, ensure_ascii=False), flush=True)`;

export async function testHook(body: unknown, approvals: ExecutionApprovals, port: HookTestPort, signal: AbortSignal) {
  const input = request.parse(body);
  signal.throwIfAborted();
  const config = parseTrainConfig(input.config);
  const hook = config.hooks[input.hookIndex];
  if (!hook || executionReview(config).sha256 !== input.sha256 || Buffer.byteLength(hook.script) > 262_144) {
    throw new PackError('HOOK_TEST_CHANGED', '选中的钩子或审核摘要已变化', 409);
  }
  const authorize = () => {
    signal.throwIfAborted();
    try { approvals.check(config); }
    catch { throw new PackError('APPROVAL_REQUIRED', '此配置包含尚未确认的可执行内容', 409); }
  };
  const isolated = input.mode === 'sandbox';
  if (isolated) {
    if (!port.isolatedExecution) throw new PackError('HOOK_SANDBOX_UNAVAILABLE', '当前运行环境只提供语法检查', 422);
    authorize();
  }
  const output = await port.run([
    'import json, math, os, re, shutil, signal, subprocess, sys, tempfile, threading, time',
    'from pathlib import Path', HOOK_PROCESS, SCRIPT_REDACTION, HOOK_RUNNER,
    isolated ? WINDOWS_HOOK_SANDBOX : '', driver,
  ].join('\n\n'), JSON.stringify({mode:input.mode, hook}), signal, isolated ? authorize : undefined);
  signal.throwIfAborted();
  if (Buffer.byteLength(output) > 65_536) throw new Error('钩子试跑输出超限');
  const records = output.split(/\r?\n/).filter(line => line.startsWith(prefix));
  if (records.length !== 1) throw new Error('钩子试跑没有返回有效结果');
  const result = reply.parse(JSON.parse(records[0]!.slice(prefix.length)));
  return {ok:result.code === 0, exitCode:result.code, stdout:result.stdout, stderr:result.stderr,
    elapsedMs:result.elapsedMs, mode:input.mode};
}

/** Parse source with a trusted interpreter path. The request never chooses this executable. */
export function localHookSyntaxPort(python: string): HookTestPort {
  return localHookPort(python, false);
}

export function localHookPort(python: string, enableContainer = process.platform === 'win32'): HookTestPort {
  if (!path.isAbsolute(python)) throw new Error('需配置可信的本机 Python 路径');
  return {
    isolatedExecution:enableContainer && process.platform === 'win32',
    run(program, input, signal, authorize) {
      signal.throwIfAborted();
      return new Promise<string>((resolve, reject) => {
        const allowed = /^(?:PATH|SystemRoot|WINDIR|PATHEXT|TEMP|TMP|LANG|LC_ALL)$/i;
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)));
        const child = spawn(python, ['-I','-B','-S','-X','utf8','-c',program], {
          env, stdio:['pipe','pipe','ignore'], shell:false, windowsHide:true,
        });
        let output = Buffer.alloc(0), failure: Error | undefined, stopping = false;
        let confirmed = false;
        const end = (error: Error) => {
          failure ??= error;
          if (stopping) return;
          stopping = true;
          if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
          // Closing the pipe cancels the job while the trusted supervisor
          // retains ownership of profile and scratch-directory cleanup.
          if (authorize) { child.stdin.end(); return; }
          if (process.platform === 'win32') {
            const system = process.env.SystemRoot ?? 'C:/Windows';
            const killer = spawn(path.join(system,'System32','taskkill.exe'), ['/PID',String(child.pid),'/T','/F'],
              {stdio:'ignore', shell:false, windowsHide:true});
            killer.once('error', () => child.kill());
          } else child.kill('SIGTERM');
        };
        const abort = () => end(new Error('钩子检查已取消'));
        const timer = setTimeout(() => end(new Error('钩子检查超时')), authorize ? 120_000 : 22_000);
        signal.addEventListener('abort', abort, {once:true});
        if (signal.aborted) abort();
        child.stdin.on('error', () => { failure ??= new Error('钩子检查未完成'); });
        child.stdout.on('data', (data: Buffer) => {
          if (output.length + data.length > 65_536) end(new Error('钩子检查输出超限'));
          else output = Buffer.concat([output,data]);
          if (authorize && !confirmed && !stopping && /^__STELAXIS_HOOK_ARMED__\r?\n/.test(output.toString('utf8'))) {
            try {
              authorize();
              confirmed = true;
              child.stdin.write('GO\n');
            } catch { end(new Error('试跑前执行授权已撤销')); }
          }
        });
        child.once('error', () => { failure ??= new Error('无法启动钩子语法检查'); });
        child.once('close', code => {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          if (failure || code !== 0) reject(failure ?? new Error('钩子检查进程未完成'));
          else if (authorize && !confirmed) reject(new Error('未能启动 Windows 隔离环境，钩子未执行'));
          else resolve(output.toString('utf8'));
        });
        if (stopping) return;
        if (authorize) child.stdin.write(input + '\n');
        else child.stdin.end(input + '\n');
      });
    },
  };
}
