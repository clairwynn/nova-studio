import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import type { AccountStore, AccountStoreConfig, PendingOAuthState, SavedAccountMeta } from './accountStore.js';
import { buildColabResolveSnippet } from './wslHost.js';
import { shellQuote, stripAnsi, winPathToWsl } from './wslTransport.js';

/** The child process and login state live here. The store owns all saved identities and the shared slot lock. */
export class AccountLogin {
  private oauthProc: ChildProcess | null = null;
  private expectedEmail?: string;
  private oauthInProgress = false;
  private oauthState: PendingOAuthState | null = null;
  private oauthDonePromise: Promise<{ ok: boolean; error?: string }> | null = null;

  constructor(
    private readonly cfg: AccountStoreConfig,
    private readonly host: Pick<AccountStore, 'slotLock' | 'callHelper' | 'syncSlotStatus' | 'listSaved'>,
    private readonly remember: (tempId: string, email: string, mode: 'login' | 'backup') => Promise<SavedAccountMeta>,
  ) {}

  dispose(): void {
    if (this.oauthProc) {
      try {
        this.oauthProc.stdin?.end();
        this.oauthProc.kill();
      } catch {
        // ignore
      }
      this.oauthProc = null;
    }
    this.oauthInProgress = false;
  }

  getPendingOAuth(): PendingOAuthState | null {
    return this.oauthState ? { ...this.oauthState } : null;
  }

  isOAuthInProgress(): boolean {
    return this.oauthInProgress || this.oauthProc !== null;
  }

  async startOAuthLogin(
    onCloseTunnels: () => Promise<void>,
    opts?: { forceReplaceUnadopted?: boolean; expectedEmail?: string },
  ): Promise<PendingOAuthState> {
    if (this.oauthProc && this.oauthState) {
      return this.getPendingOAuth()!;
    }
    return this.host.slotLock.acquireWrite(async () => {
      if (this.oauthProc && this.oauthState) {
        return this.getPendingOAuth()!;
      }
      this.expectedEmail = opts?.expectedEmail;
      this.oauthInProgress = true;
      try {
        await onCloseTunnels();
        const status = await this.host.syncSlotStatus();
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
          const ad = await this.host.callHelper<{ email?: string }>('adopt', [tempId]);
          if (ad.ok && ad.data?.email) {
            await this.remember(tempId, ad.data.email, 'backup');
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
          ? ['--force', ...this.host.listSaved().map((a) => a.id)]
          : this.host.listSaved().map((a) => a.id);
        const begin = await this.host.callHelper('begin-add', beginArgs);
        if (!begin.ok) {
          throw new Error(begin.error?.detail || '无法初始化 OAuth 登录流程');
        }

        this.oauthState = { phase: 'starting', authUrl: null };
        const distro = this.cfg.getDistro();
        const helperWsl = winPathToWsl(path.join(this.cfg.pluginRootDir, 'scripts', 'stelaxis_account_helper.py'));
        const cmd = `${buildColabResolveSnippet(this.cfg.getColabPath(), this.cfg.getPythonPath(), this.cfg.getProxyUrl?.())}
if [ -z "$STELAXIS_PY" ]; then echo "colab python 未安装" >&2; exit 1; fi
exec "$STELAXIS_PY" -u ${shellQuote(helperWsl)} oauth-login`;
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

        const buffers = { stdout: '', stderr: '' };
        const parseLine = (rawLine: string) => {
          const line = rawLine.trim();
          if (!line) return;
          if (!authUrlResolved && line.startsWith('__STELAXIS_AUTH_URL__ ')) {
            const url = line.slice('__STELAXIS_AUTH_URL__ '.length).trim();
            if (url.startsWith('https://accounts.google.com/')) {
              authUrlResolved = true;
              clearTimeout(urlTimer);
              resolveUrl?.(url);
            }
          }
          if (line.startsWith('__STELAXIS_RESULT__ ')) {
            try {
              const parsed = JSON.parse(line.slice('__STELAXIS_RESULT__ '.length)) as { ok?: boolean; error?: { detail?: string } };
              if (!parsed.ok && parsed.error?.detail) resultError = parsed.error.detail;
            } catch { /* Ignore unrelated CLI output. */ }
          }
        };
        const onChunk = (channel: keyof typeof buffers, buf: Buffer) => {
          const text = stripAnsi(buf.toString('utf8'));
          combined = (combined + text).slice(-2_048);
          const lines = (buffers[channel] + text).split(/\r?\n/);
          buffers[channel] = (lines.pop() ?? '').slice(-32_768);
          for (const rawLine of lines) parseLine(rawLine);
        };
        child.stdout?.on('data', (buf: Buffer) => onChunk('stdout', buf));
        child.stderr?.on('data', (buf: Buffer) => onChunk('stderr', buf));

        this.oauthDonePromise = new Promise((resolve) => {
          let completed = false;
          const finishDone = (ok: boolean, error?: string) => {
            if (completed) return;
            completed = true;
            clearTimeout(urlTimer);
            parseLine(buffers.stdout);
            parseLine(buffers.stderr);
            buffers.stdout = '';
            buffers.stderr = '';
            if (!authUrlResolved) {
              rejectUrl?.(new Error(error || resultError || `colab 登录进程提前退出：${combined.slice(-240)}`));
            }
            if (this.oauthProc === child) this.oauthProc = null;
            if (!ok && this.oauthState?.phase === 'awaiting_code') {
              this.oauthInProgress = false;
              this.oauthState = { phase: 'failed', authUrl: null, error: error || resultError || 'OAuth 登录进程意外退出' };
              void this.host.callHelper('rollback-add', []).catch(() => {});
              this.cfg.onOAuthChanged?.();
            }
            resolve({ ok, error: error || resultError || undefined });
          };
          child.once('error', (err) => finishDone(false, err.message));
          child.once('close', (code) =>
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
    return this.host.slotLock.acquireWrite(async () => {
      if (!this.oauthProc || !this.oauthDonePromise) {
        throw new Error('当前没有进行中的 OAuth 登录流程');
      }
      this.oauthState = { phase: 'verifying', authUrl: this.oauthState?.authUrl ?? null };
      const proc = this.oauthProc;
      const donePromise = this.oauthDonePromise;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (proc.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
          proc.stdin.write(`${trimmed}\n`);
        }
        const done = await Promise.race([
          donePromise,
          new Promise<{ ok: boolean; error?: string }>((resolve) =>
            timer = setTimeout(() => {
              try {
                proc.stdin?.end();
                proc.kill();
              } catch {
                // ignore
              }
              resolve({ ok: false, error: 'Google 授权码验证超时（45s），请检查代理或重试' });
            }, 45_000),
          ),
        ]);
        if (!done.ok) {
          this.oauthState = { phase: 'failed', authUrl: null, error: done.error || '授权码验证失败' };
          throw new Error(done.error || 'Google 授权码验证失败，已自动回滚原账号');
        }

        const tempId = `a${crypto.randomBytes(5).toString('hex')}`;
        const fin = await this.host.callHelper<{ email?: string }>('finish-add', [tempId]);
        if (!fin.ok || !fin.data?.email) {
          this.oauthState = { phase: 'failed', authUrl: null, error: fin.error?.detail || '验证新登录凭据失败' };
          throw new Error(fin.error?.detail || '验证新登录凭据失败');
        }

        if (this.expectedEmail && this.expectedEmail.toLowerCase() !== fin.data.email.toLowerCase()) {
          throw new Error('授权的账号与选择的账号不一致');
        }
        const verified = await this.remember(tempId, fin.data.email, 'login');
        this.oauthState = null;
        return verified;
      } catch (error) {
        await this.host.callHelper('rollback-add', []).catch(() => {});
        this.oauthState = { phase: 'failed', authUrl: null, error: error instanceof Error ? error.message : String(error) };
        throw error;
      } finally {
        clearTimeout(timer);
        this.expectedEmail = undefined;
        this.oauthInProgress = false;
        this.oauthDonePromise = null;
      }
    }, 30_000);
  }

  private async cancelOAuthLoginInternal(): Promise<void> {
    if (this.oauthProc) {
      try {
        this.oauthProc.stdin?.end();
        this.oauthProc.kill();
      } catch {
        // ignore
      }
      this.oauthProc = null;
    }
    this.oauthDonePromise = null;
    this.oauthInProgress = false;
    this.oauthState = null;
    await this.host.callHelper('rollback-add', []).catch(() => {});
  }

  async cancelOAuthLogin(): Promise<void> {
    await this.host.slotLock
      .acquireWrite(async () => {
        await this.cancelOAuthLoginInternal();
      }, 10_000)
      .catch(async () => {
        await this.cancelOAuthLoginInternal();
      });
  }
}
