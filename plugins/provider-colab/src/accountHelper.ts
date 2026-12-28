import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { AccountStoreConfig } from './accountStore.js';
import { buildColabResolveSnippet } from './wslHost.js';
import { shellQuote, stripAnsi, winPathToWsl } from './wslTransport.js';

export interface HelperResponse<T = Record<string, unknown>> {
  ok: boolean;
  data?: T;
  error?: { kind: string; detail: string; field?: string };
}

export class AccountHelper {
  private helperProc: ChildProcess | null = null;
  private helperSignature = '';
  private helperStdoutBuf = '';
  private helperStderrTail = '';
  private helperQueue: Promise<unknown> = Promise.resolve();

  constructor(private readonly cfg: AccountStoreConfig) {}

  stopHelper(): void {
    if (this.helperProc) {
      try {
        this.helperProc.stdin?.end();
        this.helperProc.kill();
      } catch {
        // ignore
      }
      this.helperProc = null;
      this.helperSignature = '';
      this.helperStdoutBuf = '';
      this.helperStderrTail = '';
    }
  }

  async callHelper<T = Record<string, unknown>>(
    op: string,
    args: string[] = [],
    inputBuf?: Buffer,
    timeoutMs = 45_000,
    dispatchGuard?: { check: () => boolean; onDispatch: () => void },
  ): Promise<HelperResponse<T>> {
    const task = this.helperQueue.then(() => this.execHelperOne<T>(op, args, inputBuf, timeoutMs, dispatchGuard));
    this.helperQueue = task.catch(() => {});
    return task;
  }

  private currentHelperSignature(): string {
    return [
      this.cfg.getDistro(),
      this.cfg.getColabPath(),
      this.cfg.getPythonPath(),
      this.cfg.getProxyUrl?.() ?? '',
    ].join('|');
  }

  private async ensureHelperProc(): Promise<ChildProcess> {
    const sig = this.currentHelperSignature();
    if (
      this.helperProc &&
      !this.helperProc.killed &&
      this.helperProc.exitCode === null &&
      this.helperSignature === sig
    ) {
      return this.helperProc;
    }
    this.stopHelper();
    const distro = this.cfg.getDistro();
    await this.cfg.keepalive.ensure(distro);
    const scriptWsl = winPathToWsl(path.join(this.cfg.pluginRootDir, 'scripts', 'stelaxis_account_helper.py'));
    const boot = `${buildColabResolveSnippet(this.cfg.getColabPath(), this.cfg.getPythonPath(), this.cfg.getProxyUrl?.())}
if [ -z "$STELAXIS_PY" ]; then
  echo '__STELAXIS_RESULT__ {"ok":false,"error":{"kind":"not_installed","detail":"colab python not found"}}'
  exit 1
fi
exec "$STELAXIS_PY" -u ${shellQuote(scriptWsl)} serve`;
    const b64 = Buffer.from(boot, 'utf8').toString('base64');
    const child = spawn(
      'wsl.exe',
      ['-d', distro, '--', 'bash', '-lc', `source <(echo ${b64} | base64 -d)`],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, WSL_UTF8: '1' } },
    );
    this.helperProc = child;
    this.helperSignature = sig;
    this.helperStdoutBuf = '';
    this.helperStderrTail = '';
    child.stdin?.on('error', () => {});
    // Keep a rolling 4 KB tail of stderr so helper crashes surface real Python tracebacks without deadlocking pipes
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = stripAnsi(chunk.toString('utf8'));
      this.helperStderrTail = (this.helperStderrTail + text).slice(-4096);
    });
    child.on('error', () => {
      if (this.helperProc === child) {
        this.helperProc = null;
        this.helperSignature = '';
        this.helperStdoutBuf = '';
      }
    });
    child.on('exit', () => {
      if (this.helperProc === child) {
        this.helperProc = null;
        this.helperSignature = '';
        this.helperStdoutBuf = '';
      }
    });
    return child;
  }

  private async execHelperOne<T>(
    op: string,
    args: string[],
    inputBuf?: Buffer,
    timeoutMs = 45_000,
    dispatchGuard?: { check: () => boolean; onDispatch: () => void },
  ): Promise<HelperResponse<T>> {
    const changed = (): HelperResponse<T> => ({
      ok: false, error: { kind: 'compute_session_changed', detail: '已核准会话无法确认' },
    });
    if (dispatchGuard && !dispatchGuard.check()) return changed();
    const child = await this.ensureHelperProc();
    if (dispatchGuard && !dispatchGuard.check()) return changed();
    return new Promise((resolve) => {
      let settled = false;
      const done = (res: HelperResponse<T>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.off('data', onData);
        child.off('close', onExit);
        child.off('error', onError);
        resolve(res);
      };
      const timer = setTimeout(() => {
        this.stopHelper();
        done({ ok: false, error: { kind: 'timeout', detail: `helper ${op} timed out` } });
      }, timeoutMs);

      const processLines = () => {
        let nlIdx: number;
        while ((nlIdx = this.helperStdoutBuf.indexOf('\n')) !== -1) {
          const line = this.helperStdoutBuf.slice(0, nlIdx).replace(/\r$/, '');
          this.helperStdoutBuf = this.helperStdoutBuf.slice(nlIdx + 1);
          if (line.startsWith('__STELAXIS_RESULT__ ')) {
            const jsonText = line.slice('__STELAXIS_RESULT__ '.length).trim();
            try {
              const parsed = JSON.parse(jsonText) as { ok?: boolean; error?: { kind: string; detail: string; field?: string } };
              if (parsed.ok === true && !parsed.error) {
                done({ ok: true, data: parsed as unknown as T });
              } else {
                done({ ok: false, error: parsed.error ?? { kind: 'other', detail: 'unknown helper error' } });
              }
            } catch {
              this.stopHelper();
              done({ ok: false, error: { kind: 'parse', detail: 'malformed helper json' } });
            }
            return;
          }
        }
      };

      const onData = (chunk: Buffer) => {
        this.helperStdoutBuf += chunk.toString('utf8');
        processLines();
      };
      const onExit = () => {
        const tail = this.helperStderrTail.trim().slice(-300);
        done({
          ok: false,
          error: {
            kind: 'process_exited',
            detail: tail ? `account helper exited: ${tail}` : 'account helper exited unexpectedly',
          },
        });
      };
      const onError = (err: Error) => {
        done({ ok: false, error: { kind: 'spawn_error', detail: err.message } });
      };
      child.stdout?.on('data', onData);
      child.once('close', onExit);
      child.once('error', onError);

      const payload = JSON.stringify({
        op,
        args,
        ...(inputBuf ? { input_b64: inputBuf.toString('base64') } : {}),
      });
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        dispatchGuard?.onDispatch();
        child.stdin.write(`${payload}\n`);
      } else {
        done({ ok: false, error: { kind: 'process_exited', detail: 'account helper stdin closed' } });
      }
    });
  }
}
