import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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
 * RW lock serializing CLI slot switches/logins against concurrent read/exec calls.
 */
export class SlotLock {
  private readers = 0;
  private writing = false;
  private queue: { kind: 'read' | 'write'; resolve: () => void }[] = [];

  async acquireRead<T>(fn: () => Promise<T>): Promise<T> {
    if (this.writing || this.queue.some((q) => q.kind === 'write')) {
      await new Promise<void>((resolve) => this.queue.push({ kind: 'read', resolve }));
    }
    this.readers++;
    try {
      return await fn();
    } finally {
      this.readers--;
      this.drain();
    }
  }

  async acquireWrite<T>(fn: () => Promise<T>, timeoutMs = 8_000): Promise<T> {
    if (this.writing || this.readers > 0) {
      await new Promise<void>((resolve, reject) => {
        const entry = { kind: 'write' as const, resolve };
        const timer = setTimeout(() => {
          this.queue = this.queue.filter((q) => q !== entry);
          reject(new Error('等待账号槽位锁超时，请稍后再试'));
        }, timeoutMs);
        entry.resolve = () => {
          clearTimeout(timer);
          resolve();
        };
        this.queue.push(entry);
      });
    }
    this.writing = true;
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
        next.resolve();
      }
      return;
    }
    while (this.queue.length > 0 && this.queue[0]!.kind === 'read') {
      const next = this.queue.shift()!;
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
  private helperQueue: Promise<unknown> = Promise.resolve();
  private oauthProc: ChildProcess | null = null;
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
    fs.mkdirSync(path.dirname(this.accountsFile), { recursive: true });
    const tmp = `${this.accountsFile}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, accounts: this.accounts }, null, 2), 'utf8');
    fs.renameSync(tmp, this.accountsFile);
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

  stopHelper(): void {
    if (this.helperProc) {
      try {
        this.helperProc.stdin?.end();
        this.helperProc.kill();
      } catch {
        // ignore
      }
      this.helperProc = null;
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

  private async ensureHelperProc(): Promise<ChildProcess> {
    if (this.helperProc && !this.helperProc.killed && this.helperProc.exitCode === null) {
      return this.helperProc;
    }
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
    child.on('exit', () => {
      if (this.helperProc === child) this.helperProc = null;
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
      let buf = '';
      let settled = false;
      const done = (res: HelperResponse<T>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.off('data', onData);
        child.off('exit', onExit);
        resolve(res);
      };
      const timer = setTimeout(() => {
        this.stopHelper();
        done({ ok: false, error: { kind: 'timeout', detail: `helper ${op} timed out` } });
      }, timeoutMs);

      const onData = (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        for (const line of buf.split(/\r?\n/)) {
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
              done({ ok: false, error: { kind: 'parse', detail: 'malformed helper json' } });
            }
            return;
          }
        }
      };
      const onExit = () => {
        done({ ok: false, error: { kind: 'process_exited', detail: 'account helper exited unexpectedly' } });
      };
      child.stdout?.on('data', onData);
      child.once('exit', onExit);

      const payload = JSON.stringify({
        op,
        args,
        ...(inputBuf ? { input_b64: inputBuf.toString('base64') } : {}),
      });
      child.stdin?.write(`${payload}\n`);
    });
  }

  async syncSlotStatus(): Promise<KeyringSlotStatus> {
    let recoveredPendingAdd = false;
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
        recoveredPendingAdd: false,
        legacyTokenPresent: false,
        error: res.error?.detail,
      };
    }

    if (res.data?.pending_add && !this.oauthProc) {
      await this.callHelper('rollback-add', []);
      recoveredPendingAdd = true;
      return this.syncSlotStatus();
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
      recoveredPendingAdd,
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
    if (this.oauthProc) {
      return this.getPendingOAuth()!;
    }
    return this.slotLock.acquireWrite(async () => {
      await onCloseTunnels();
      const status = await this.syncSlotStatus();
      if (status.unadoptedEmail) {
        // Safely save unadopted slot first so we never clobber user's existing login
        const tempId = `a${crypto.randomBytes(5).toString('hex')}`;
        const ad = await this.callHelper<{ email?: string }>('adopt', [tempId]);
        if (ad.ok && ad.data?.email) {
          const now = Date.now();
          this.accounts.push({ id: tempId, email: ad.data.email, createdAt: now, updatedAt: now });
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
BROWSER=true DISPLAY= exec "$NOVA_COLAB" whoami`;
      const b64 = Buffer.from(cmd, 'utf8').toString('base64');
      const child = spawn(
        'wsl.exe',
        ['-d', distro, '--', 'bash', '-lc', `source <(echo ${b64} | base64 -d)`],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, WSL_UTF8: '1' } },
      );
      this.oauthProc = child;

      let combined = '';
      const urlPromise = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('等待 Google OAuth 授权链接超时')), 30_000);
        const onChunk = (buf: Buffer) => {
          combined += stripAnsi(buf.toString('utf8'));
          const m = combined.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/);
          if (m) {
            clearTimeout(timer);
            resolve(m[0]);
          }
        };
        child.stdout?.on('data', onChunk);
        child.stderr?.on('data', onChunk);
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`colab whoami 提前退出（exit ${code}）：${combined.slice(-240)}`));
        });
      });

      this.oauthDonePromise = new Promise((resolve) => {
        child.once('exit', (code) => {
          if (this.oauthProc === child) this.oauthProc = null;
          resolve({ ok: code === 0, error: code === 0 ? undefined : combined.slice(-260) });
        });
      });

      try {
        const authUrl = await urlPromise;
        this.oauthState = { phase: 'awaiting_code', authUrl };
        return { ...this.oauthState };
      } catch (err) {
        await this.cancelOAuthLogin();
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
    this.oauthState = { phase: 'verifying', authUrl: this.oauthState?.authUrl ?? null };
    this.oauthProc.stdin?.write(`${trimmed}\n`);
    const done = await this.oauthDonePromise;
    if (!done.ok) {
      await this.callHelper('rollback-add', []);
      this.oauthState = { phase: 'failed', authUrl: null, error: done.error || '授权码验证失败' };
      throw new Error(done.error || 'Google 授权码验证失败，已自动回滚原账号');
    }

    const tempId = `a${crypto.randomBytes(5).toString('hex')}`;
    const fin = await this.callHelper<{ email?: string }>('finish-add', [tempId]);
    if (!fin.ok || !fin.data?.email) {
      await this.callHelper('rollback-add', []);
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
  }

  async cancelOAuthLogin(): Promise<void> {
    if (this.oauthProc) {
      try {
        this.oauthProc.kill();
      } catch {
        // ignore
      }
      this.oauthProc = null;
    }
    this.oauthDonePromise = null;
    this.oauthState = null;
    await this.callHelper('rollback-add', []).catch(() => {});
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
    const target = this.accounts.find((a) => a.id === targetId);
    if (!target) throw new Error(`找不到账号：${targetId}`);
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
