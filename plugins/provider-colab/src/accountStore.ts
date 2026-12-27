import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './atomicFs.js';
import { assertAccountId } from './validators.js';
import { buildAccountStatePathExpr, buildColabResolveSnippet, type WslHostKeepalive } from './wslHost.js';
import { runWslScript, shellQuote, stripAnsi, winPathToWsl } from './wslTransport.js';

export interface SavedAccountMeta {
  id: string;
  email: string;
  createdAt: number;
  updatedAt: number;
}

export interface KeyringSlotStatus {
  ok: boolean;
  keyringAvailable: boolean;
  hasToken: boolean;
  activeAccountId: string | null;
  slotEmail: string | null;
  unadoptedEmail: string | null;
  emailError?: string | null;
  emailErrorDetail?: string | null;
  recoveredPendingAdd: boolean;
  legacyTokenPresent: boolean;
  error?: string;
}

export interface PendingOAuthState {
  phase: 'starting' | 'awaiting_code' | 'verifying' | 'failed';
  authUrl: string | null;
  error?: string;
}

export interface HelperResponse<T = Record<string, unknown>> {
  ok: boolean;
  data?: T;
  error?: { kind: string; detail: string; field?: string };
}

/**
 * Fair RW lock serializing CLI slot switches/logins against concurrent read/exec calls.
 * Synchronously reserves the lock inside drain() so newly arriving callers cannot jump ahead
 * of a woken waiter in the microtask gap.
 */
export class SlotLock {
  private readers = 0;
  private writing = false;
  private queue: { kind: 'read' | 'write'; resolve: () => void }[] = [];

  async acquireRead<T>(fn: () => Promise<T>): Promise<T> {
    if (this.writing || this.queue.some((q) => q.kind === 'write')) {
      await new Promise<void>((resolve) => this.queue.push({ kind: 'read', resolve }));
    } else {
      this.readers++;
    }
    try {
      return await fn();
    } finally {
      this.readers--;
      this.drain();
    }
  }

  async acquireWrite<T>(fn: () => Promise<T>, timeoutMs = 8_000): Promise<T> {
    if (this.writing || this.readers > 0 || this.queue.length > 0) {
      await new Promise<void>((resolve, reject) => {
        const entry = { kind: 'write' as const, resolve };
        const timer = setTimeout(() => {
          this.queue = this.queue.filter((q) => q !== entry);
          this.drain();
          reject(new Error('等待账号槽位锁超时，请稍后再试'));
        }, timeoutMs);
        entry.resolve = () => {
          clearTimeout(timer);
          resolve();
        };
        this.queue.push(entry);
      });
    } else {
      this.writing = true;
    }
    try {
      return await fn();
    } finally {
      this.writing = false;
      this.drain();
    }
  }

  private drain(): void {
    if (this.writing) return;
    if (this.queue.length === 0) return;
    if (this.queue[0]!.kind === 'write') {
      if (this.readers === 0) {
        const next = this.queue.shift()!;
        this.writing = true;
        next.resolve();
      }
      return;
    }
    while (this.queue.length > 0 && this.queue[0]!.kind === 'read') {
      const next = this.queue.shift()!;
      this.readers++;
      next.resolve();
    }
  }
}

export interface AccountStoreConfig {
  dataDir: string;
  pluginRootDir: string;
  getDistro: () => string;
  getColabPath: () => string;
  getPythonPath: () => string;
  getProxyUrl?: () => string;
  keepalive: WslHostKeepalive;
  onOAuthChanged?: () => void;
}

export class AccountStore {
  readonly slotLock = new SlotLock();
  private readonly accountsFile: string;
  private accounts: SavedAccountMeta[] = [];
  private activeAccountId: string | null = null;
  private helperProc: ChildProcess | null = null;
  private helperSignature = '';
  private helperStdoutBuf = '';
  private helperStderrTail = '';
  private helperQueue: Promise<unknown> = Promise.resolve();
  private oauthProc: ChildProcess | null = null;
  private oauthInProgress = false;
  private oauthState: PendingOAuthState | null = null;
  private oauthDonePromise: Promise<{ ok: boolean; error?: string }> | null = null;

  constructor(private readonly cfg: AccountStoreConfig) {
    this.accountsFile = path.join(cfg.dataDir, 'accounts.json');
    this.accounts = this.loadAccounts();
  }

  dispose(): void {
    this.stopHelper();
    if (this.oauthProc) {
      try {
        this.oauthProc.kill();
      } catch {
        // ignore
      }
      this.oauthProc = null;
    }
    this.oauthInProgress = false;
  }

  private loadAccounts(): SavedAccountMeta[] {
    if (!fs.existsSync(this.accountsFile)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.accountsFile, 'utf8')) as { accounts?: SavedAccountMeta[] };
      return Array.isArray(raw.accounts) ? raw.accounts : [];
    } catch {
      return [];
    }
  }

  private saveAccounts(): void {
    atomicWriteJson(this.accountsFile, { version: 1, accounts: this.accounts });
  }

  hasConfirmedNoSavedAccounts(): boolean {
    if (this.accounts.length || this.activeAccountId || this.isOAuthInProgress()) return false;
    try {
      const stored = JSON.parse(fs.readFileSync(this.accountsFile, 'utf8')) as { version?: number; accounts?: unknown[] };
      return stored.version === 1 && Array.isArray(stored.accounts) && stored.accounts.length === 0;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }

  listSaved(): SavedAccountMeta[] {
    return this.accounts.map((a) => ({ ...a }));
  }

  getActiveAccountId(): string | null {
    return this.activeAccountId;
  }

  getPendingOAuth(): PendingOAuthState | null {
    return this.oauthState ? { ...this.oauthState } : null;
  }

  isOAuthInProgress(): boolean {
    return this.oauthInProgress || this.oauthProc !== null;
  }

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
    const scriptWsl = winPathToWsl(path.join(this.cfg.pluginRootDir, 'scripts', 'nova_account_helper.py'));
    const boot = `${buildColabResolveSnippet(this.cfg.getColabPath(), this.cfg.getPythonPath(), this.cfg.getProxyUrl?.())}
if [ -z "$NOVA_PY" ]; then
  echo '__NOVA_RESULT__ {"ok":false,"error":{"kind":"not_installed","detail":"colab python not found"}}'
  exit 1
fi
exec "$NOVA_PY" -u ${shellQuote(scriptWsl)} serve`;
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
          if (line.startsWith('__NOVA_RESULT__ ')) {
            const jsonText = line.slice('__NOVA_RESULT__ '.length).trim();
            try {
              const parsed = JSON.parse(jsonText) as { ok?: boolean; error?: { kind: string; detail: string; field?: string } };
              if (parsed.ok) {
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

  async syncSlotStatus(depth = 0, alreadyRecovered = false): Promise<KeyringSlotStatus> {
    const knownIds = this.accounts.map((a) => a.id);
    const res = await this.callHelper<{
      has_token?: boolean;
      email?: string | null;
      matches?: string | null;
      pending_add?: boolean;
      legacy_token?: boolean;
      email_error?: string | null;
      email_error_detail?: string | null;
    }>('status', knownIds);

    if (!res.ok) {
      return {
        ok: false,
        keyringAvailable: res.error?.kind !== 'keyring_unavailable' && res.error?.kind !== 'not_installed',
        hasToken: false,
        activeAccountId: this.activeAccountId,
        slotEmail: null,
        unadoptedEmail: null,
        emailError: null,
        emailErrorDetail: null,
        recoveredPendingAdd: alreadyRecovered,
        legacyTokenPresent: false,
        error: res.error?.detail,
      };
    }

    if (res.data?.pending_add && !this.isOAuthInProgress() && depth < 1) {
      await this.callHelper('rollback-add', []).catch(() => {});
      return this.syncSlotStatus(depth + 1, true);
    }

    const matched = res.data?.matches ?? null;
    this.activeAccountId = matched;
    const hasToken = Boolean(res.data?.has_token);
    const slotEmail = res.data?.email ?? null;
    const emailError = res.data?.email_error ?? null;
    const emailErrorDetail = res.data?.email_error_detail ?? null;
    const unadoptedEmail = hasToken && !matched ? (slotEmail || '已登录的标准 colab-cli 账号') : null;

    return {
      ok: true,
      keyringAvailable: true,
      hasToken,
      activeAccountId: matched,
      slotEmail,
      unadoptedEmail,
      emailError,
      emailErrorDetail,
      recoveredPendingAdd: alreadyRecovered,
      legacyTokenPresent: Boolean(res.data?.legacy_token),
    };
  }

  async clearLegacyToken(): Promise<void> {
    const res = await this.callHelper('clear-legacy', []);
    if (!res.ok) {
      throw new Error(res.error?.detail || '清理旧版 token.json 失败');
    }
  }

  async adoptCliAccount(): Promise<SavedAccountMeta> {
    return this.slotLock.acquireWrite(async () => {
      const tempId = `a${crypto.randomBytes(5).toString('hex')}`;
      const res = await this.callHelper<{ email?: string }>('adopt', [tempId]);
      if (!res.ok || !res.data?.email) {
        throw new Error(res.error?.detail || '认领标准 colab-cli 账号失败');
      }
      const email = res.data.email;
      const existing = this.accounts.find((a) => a.email.toLowerCase() === email.toLowerCase());
      let finalId = tempId;
      if (existing) {
        await this.callHelper('adopt', [existing.id]);
        await this.callHelper('remove', [tempId, existing.id]);
        existing.updatedAt = Date.now();
        finalId = existing.id;
      } else {
        const now = Date.now();
        this.accounts.push({ id: tempId, email, createdAt: now, updatedAt: now });
      }
      this.activeAccountId = finalId;
      this.saveAccounts();
      await this.ensureAccountStateDir(finalId, true);
      return this.accounts.find((a) => a.id === finalId)!;
    });
  }

  async startOAuthLogin(
    onCloseTunnels: () => Promise<void>,
    opts?: { forceReplaceUnadopted?: boolean },
  ): Promise<PendingOAuthState> {
    if (this.oauthProc && this.oauthState) {
      return this.getPendingOAuth()!;
    }
    return this.slotLock.acquireWrite(async () => {
      if (this.oauthProc && this.oauthState) {
        return this.getPendingOAuth()!;
      }
      this.oauthInProgress = true;
      try {
        await onCloseTunnels();
        const status = await this.syncSlotStatus();
        if (!status.ok) {
          throw new Error(status.error || '无法读取 WSL Keyring 状态');
        }
        if (!status.keyringAvailable) {
          throw new Error('WSL 系统密钥环不可用，请先在环境引导中修复密钥环后端（keyrings.alt）');
        }
        let allowForceReplace = Boolean(opts?.forceReplaceUnadopted);
        if (status.unadoptedEmail) {
          // Try adopting valid unadopted CLI credential first so we never clobber an active login
          const tempId = `a${crypto.randomBytes(5).toString('hex')}`;
          const ad = await this.callHelper<{ email?: string }>('adopt', [tempId]);
          if (ad.ok && ad.data?.email) {
            const existing = this.accounts.find((a) => a.email.toLowerCase() === ad.data!.email!.toLowerCase());
            if (existing) {
              await this.callHelper('adopt', [existing.id]);
              await this.callHelper('remove', [tempId, existing.id]);
              existing.updatedAt = Date.now();
            } else {
              const now = Date.now();
              this.accounts.push({ id: tempId, email: ad.data.email, createdAt: now, updatedAt: now });
            }
            this.saveAccounts();
          } else if (ad.error?.kind === 'auth_expired' || ad.error?.kind === 'login_verification_failed') {
            // Existing unadopted CLI token is expired/revoked — back it up via pending-add and allow fresh login
            allowForceReplace = true;
          } else if (ad.error?.kind === 'network_error' && !allowForceReplace) {
            throw new Error(
              ad.error.detail ||
                '检测到 WSL 中已有未认领凭据，但当前无法连接 Google 校验。请先确保代理畅通，或点击「跳过旧凭据并重新登录」。',
            );
          }
        }

        const beginArgs = allowForceReplace
          ? ['--force', ...this.accounts.map((a) => a.id)]
          : this.accounts.map((a) => a.id);
        const begin = await this.callHelper('begin-add', beginArgs);
        if (!begin.ok) {
          throw new Error(begin.error?.detail || '无法初始化 OAuth 登录流程');
        }

        this.oauthState = { phase: 'starting', authUrl: null };
        const distro = this.cfg.getDistro();
        const helperWsl = winPathToWsl(path.join(this.cfg.pluginRootDir, 'scripts', 'nova_account_helper.py'));
        const cmd = `${buildColabResolveSnippet(this.cfg.getColabPath(), this.cfg.getPythonPath(), this.cfg.getProxyUrl?.())}
if [ -z "$NOVA_PY" ]; then echo "colab python 未安装" >&2; exit 1; fi
exec "$NOVA_PY" -u ${shellQuote(helperWsl)} oauth-login`;
        const b64 = Buffer.from(cmd, 'utf8').toString('base64');
        const child = spawn(
          'wsl.exe',
          ['-d', distro, '--', 'bash', '-lc', `source <(echo ${b64} | base64 -d)`],
          { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, WSL_UTF8: '1' } },
        );
        child.stdin?.on('error', () => {});
        this.oauthProc = child;

        let combined = '';
        let resultError: string | null = null;
        let authUrlResolved = false;
        let resolveUrl: ((url: string) => void) | null = null;
        let rejectUrl: ((err: Error) => void) | null = null;

        const urlPromise = new Promise<string>((resolve, reject) => {
          resolveUrl = resolve;
          rejectUrl = reject;
        });
        const urlTimer = setTimeout(() => {
          if (!authUrlResolved) {
            rejectUrl?.(new Error('等待 Google OAuth 授权链接超时'));
          }
        }, 30_000);

        // Keep draining stdout/stderr for the ENTIRE child lifetime so buffers never stall and post-submit errors are captured
        const onChunk = (buf: Buffer) => {
          const text = stripAnsi(buf.toString('utf8'));
          combined = (combined + text).slice(-32_768);
          for (const rawLine of combined.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!authUrlResolved && line.startsWith('__NOVA_AUTH_URL__ ')) {
              const url = line.slice('__NOVA_AUTH_URL__ '.length).trim();
              if (url.startsWith('https://accounts.google.com/')) {
                authUrlResolved = true;
                clearTimeout(urlTimer);
                resolveUrl?.(url);
              }
            }
            if (line.startsWith('__NOVA_RESULT__ ')) {
              try {
                const parsed = JSON.parse(line.slice('__NOVA_RESULT__ '.length).trim()) as {
                  ok?: boolean;
                  error?: { detail?: string };
                };
                if (!parsed.ok && parsed.error?.detail) {
                  resultError = parsed.error.detail;
                }
              } catch {
                // ignore
              }
            }
          }
        };
        child.stdout?.on('data', onChunk);
        child.stderr?.on('data', onChunk);

        this.oauthDonePromise = new Promise((resolve) => {
          const finishDone = (ok: boolean, error?: string) => {
            clearTimeout(urlTimer);
            if (!authUrlResolved) {
              rejectUrl?.(new Error(error || resultError || `colab 登录进程提前退出：${combined.slice(-240)}`));
            }
            if (this.oauthProc === child) this.oauthProc = null;
            if (!ok && this.oauthState?.phase === 'awaiting_code') {
              this.oauthInProgress = false;
              this.oauthState = { phase: 'failed', authUrl: null, error: error || resultError || 'OAuth 登录进程意外退出' };
              void this.callHelper('rollback-add', []).catch(() => {});
              this.cfg.onOAuthChanged?.();
            }
            resolve({ ok, error: error || resultError || undefined });
          };
          child.once('error', (err) => finishDone(false, err.message));
          child.once('exit', (code) =>
            finishDone(code === 0, code === 0 ? undefined : resultError || combined.slice(-260)),
          );
        });

        try {
          const authUrl = await urlPromise;
          this.oauthState = { phase: 'awaiting_code', authUrl };
          return { ...this.oauthState };
        } catch (err) {
          await this.cancelOAuthLoginInternal();
          const msg = err instanceof Error ? err.message : String(err);
          this.oauthState = { phase: 'failed', authUrl: null, error: msg };
          throw err;
        }
      } catch (err) {
        this.oauthInProgress = false;
        throw err;
      }
    });
  }

  async submitOAuthCode(code: string): Promise<SavedAccountMeta> {
    const trimmed = code.trim();
    if (!trimmed) throw new Error('请粘贴 Google 授权码');
    if (!this.oauthProc || !this.oauthDonePromise) {
      throw new Error('当前没有进行中的 OAuth 登录流程');
    }
    return this.slotLock.acquireWrite(async () => {
      if (!this.oauthProc || !this.oauthDonePromise) {
        throw new Error('当前没有进行中的 OAuth 登录流程');
      }
      this.oauthState = { phase: 'verifying', authUrl: this.oauthState?.authUrl ?? null };
      const proc = this.oauthProc;
      const donePromise = this.oauthDonePromise;
      try {
        if (proc.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
          proc.stdin.write(`${trimmed}\n`);
        }
        const done = await Promise.race([
          donePromise,
          new Promise<{ ok: boolean; error?: string }>((resolve) =>
            setTimeout(() => {
              try {
                proc.kill();
              } catch {
                // ignore
              }
              resolve({ ok: false, error: 'Google 授权码验证超时（45s），请检查代理或重试' });
            }, 45_000),
          ),
        ]);
        if (!done.ok) {
          await this.callHelper('rollback-add', []).catch(() => {});
          this.oauthState = { phase: 'failed', authUrl: null, error: done.error || '授权码验证失败' };
          throw new Error(done.error || 'Google 授权码验证失败，已自动回滚原账号');
        }

        const tempId = `a${crypto.randomBytes(5).toString('hex')}`;
        const fin = await this.callHelper<{ email?: string }>('finish-add', [tempId]);
        if (!fin.ok || !fin.data?.email) {
          await this.callHelper('rollback-add', []).catch(() => {});
          this.oauthState = { phase: 'failed', authUrl: null, error: fin.error?.detail || '验证新登录凭据失败' };
          throw new Error(fin.error?.detail || '验证新登录凭据失败');
        }

        const email = fin.data.email;
        const existing = this.accounts.find((a) => a.email.toLowerCase() === email.toLowerCase());
        let finalId = tempId;
        if (existing) {
          await this.callHelper('adopt', [existing.id]);
          await this.callHelper('remove', [tempId, existing.id]);
          existing.updatedAt = Date.now();
          finalId = existing.id;
        } else {
          const now = Date.now();
          this.accounts.push({ id: tempId, email, createdAt: now, updatedAt: now });
        }
        this.activeAccountId = finalId;
        this.oauthState = null;
        this.saveAccounts();
        await this.ensureAccountStateDir(finalId, false);
        return this.accounts.find((a) => a.id === finalId)!;
      } finally {
        this.oauthInProgress = false;
        this.oauthDonePromise = null;
      }
    }, 30_000);
  }

  private async cancelOAuthLoginInternal(): Promise<void> {
    if (this.oauthProc) {
      try {
        this.oauthProc.kill();
      } catch {
        // ignore
      }
      this.oauthProc = null;
    }
    this.oauthDonePromise = null;
    this.oauthInProgress = false;
    this.oauthState = null;
    await this.callHelper('rollback-add', []).catch(() => {});
  }

  async cancelOAuthLogin(): Promise<void> {
    await this.slotLock
      .acquireWrite(async () => {
        await this.cancelOAuthLoginInternal();
      }, 10_000)
      .catch(async () => {
        await this.cancelOAuthLoginInternal();
      });
  }

  async switchAccount(targetId: string, onCloseTunnels: () => Promise<void>): Promise<SavedAccountMeta> {
    const target = this.accounts.find((a) => a.id === targetId || a.email === targetId);
    if (!target) throw new Error(`找不到账号：${targetId}`);
    return this.slotLock.acquireWrite(async () => {
      await onCloseTunnels();
      const res = await this.callHelper<{ email?: string }>('use', [target.id, ...this.accounts.map((a) => a.id)]);
      if (!res.ok) throw new Error(res.error?.detail || '切换 Google 账号失败');
      this.activeAccountId = target.id;
      target.updatedAt = Date.now();
      if (res.data?.email) target.email = res.data.email;
      this.saveAccounts();
      await this.ensureAccountStateDir(target.id, false);
      return { ...target };
    });
  }

  async removeAccount(targetId: string, hasLiveSessions: boolean): Promise<void> {
    const safeId = assertAccountId(targetId);
    const target = this.accounts.find((a) => a.id === safeId);
    if (!target) throw new Error(`找不到账号：${safeId}`);
    if (target.id === this.activeAccountId) {
      throw new Error('不能移除当前活跃账号，请先切换至其他账号');
    }
    if (hasLiveSessions) {
      throw new Error('该账号仍有运行中的云端会话，请先停卡后再移除');
    }
    return this.slotLock.acquireWrite(async () => {
      const res = await this.callHelper('remove', [target.id, ...this.accounts.map((a) => a.id)]);
      if (!res.ok) throw new Error(res.error?.detail || '移除账号凭证失败');
      this.accounts = this.accounts.filter((a) => a.id !== target.id);
      this.saveAccounts();
      const stateExpr = buildAccountStatePathExpr(target.id);
      await runWslScript(this.cfg.getDistro(), `rm -rf "$(dirname ${stateExpr})"`, { timeoutMs: 10_000 }).catch(() => {});
    });
  }

  async ensureAccountStateDir(accountId: string, copyDefaultCliState: boolean): Promise<void> {
    const stateExpr = buildAccountStatePathExpr(accountId);
    const copySnippet = copyDefaultCliState
      ? `if [ ! -f ${stateExpr} ] && [ -f "$HOME/.config/colab-cli/sessions.json" ]; then cp "$HOME/.config/colab-cli/sessions.json" ${stateExpr}; fi`
      : '';
    await runWslScript(
      this.cfg.getDistro(),
      `mkdir -p "$(dirname ${stateExpr})"\n${copySnippet}`,
      { timeoutMs: 10_000 },
    );
  }
}
