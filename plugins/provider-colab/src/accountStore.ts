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
}

export class AccountStore {
  readonly slotLock = new SlotLock();
  private readonly accountsFile: string;
  private accounts: SavedAccountMeta[] = [];
  private activeAccountId: string | null = null;
  private helperProc: ChildProcess | null = null;
  private helperSignature = '';
  private helperStdoutBuf = '';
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
    }
  }

  async callHelper<T = Record<string, unknown>>(
    op: string,
    args: string[] = [],
    inputBuf?: Buffer,
    timeoutMs = 45_000,
  ): Promise<HelperResponse<T>> {
    const task = this.helperQueue.then(() => this.execHelperOne<T>(op, args, inputBuf, timeoutMs));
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
    child.stdin?.on('error', () => {});
    // Always drain stderr so verbose keyring/urllib3 warnings never fill the OS pipe buffer and deadlock
    child.stderr?.resume();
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
  ): Promise<HelperResponse<T>> {
    const child = await this.ensureHelperProc();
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
        done({ ok: false, error: { kind: 'process_exited', detail: 'account helper exited unexpectedly' } });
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
    }>('status', knownIds);

    if (!res.ok) {
      return {
        ok: false,
        keyringAvailable: res.error?.kind !== 'keyring_unavailable',
        hasToken: false,
        activeAccountId: this.activeAccountId,
        slotEmail: null,
        unadoptedEmail: null,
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
    const unadoptedEmail = hasToken && !matched ? (slotEmail || '已登录的标准 colab-cli 账号') : null;

    return {
      ok: true,
      keyringAvailable: true,
      hasToken,
      activeAccountId: matched,
      slotEmail,
      unadoptedEmail,
      recoveredPendingAdd: alreadyRecovered,
      legacyTokenPresent: Boolean(res.data?.legacy_token),
    };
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

  async startOAuthLogin(onCloseTunnels: () => Promise<void>): Promise<PendingOAuthState> {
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
        if (status.unadoptedEmail) {
          // Safely save unadopted slot first so we never clobber user's existing login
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
          }
        }

        const begin = await this.callHelper('begin-add', this.accounts.map((a) => a.id));
        if (!begin.ok) {
          throw new Error(begin.error?.detail || '无法初始化 OAuth 登录流程');
        }

        this.oauthState = { phase: 'starting', authUrl: null };
        const distro = this.cfg.getDistro();
        const cmd = `${buildColabResolveSnippet(this.cfg.getColabPath(), this.cfg.getPythonPath(), this.cfg.getProxyUrl?.())}
if [ -z "$NOVA_COLAB" ]; then echo "colab CLI 未安装" >&2; exit 1; fi
BROWSER=true DISPLAY= exec "$NOVA_COLAB" usage`;
        const b64 = Buffer.from(cmd, 'utf8').toString('base64');
        const child = spawn(
          'wsl.exe',
          ['-d', distro, '--', 'bash', '-lc', `source <(echo ${b64} | base64 -d)`],
          { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, WSL_UTF8: '1' } },
        );
        child.stdin?.on('error', () => {});
        this.oauthProc = child;

        let combined = '';
        let onChunkRef: ((buf: Buffer) => void) | null = null;
        let onUrlErrRef: ((err: Error) => void) | null = null;
        let onUrlExitRef: ((code: number | null) => void) | null = null;
        const urlPromise = new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('等待 Google OAuth 授权链接超时')), 30_000);
          const cleanupUrlListeners = () => {
            clearTimeout(timer);
            if (onChunkRef) {
              child.stdout?.off('data', onChunkRef);
              child.stderr?.off('data', onChunkRef);
            }
            if (onUrlErrRef) child.off('error', onUrlErrRef);
            if (onUrlExitRef) child.off('exit', onUrlExitRef);
          };
          onChunkRef = (buf: Buffer) => {
            if (combined.length < 32_768) combined += stripAnsi(buf.toString('utf8'));
            const m = combined.match(/(https:\/\/accounts\.google\.com\/[^\s"'<>]+)\s/);
            if (m?.[1]) {
              cleanupUrlListeners();
              resolve(m[1]);
            }
          };
          onUrlErrRef = (err: Error) => {
            cleanupUrlListeners();
            reject(err);
          };
          onUrlExitRef = (code: number | null) => {
            cleanupUrlListeners();
            reject(new Error(`colab 登录进程提前退出（exit ${code}）：${combined.slice(-240)}`));
          };
          child.stdout?.on('data', onChunkRef);
          child.stderr?.on('data', onChunkRef);
          child.once('error', onUrlErrRef);
          child.once('exit', onUrlExitRef);
        });

        this.oauthDonePromise = new Promise((resolve) => {
          const finishDone = (ok: boolean, error?: string) => {
            if (this.oauthProc === child) this.oauthProc = null;
            // If child exited on its own while awaiting code (not inside submitOAuthCode), release lockout & rollback
            if (!ok && this.oauthState?.phase === 'awaiting_code') {
              this.oauthInProgress = false;
              this.oauthState = { phase: 'failed', authUrl: null, error: error || 'OAuth 登录进程意外退出' };
              void this.callHelper('rollback-add', []).catch(() => {});
            }
            resolve({ ok, error });
          };
          child.once('error', (err) => finishDone(false, err.message));
          child.once('exit', (code) => finishDone(code === 0, code === 0 ? undefined : combined.slice(-260)));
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
