import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './atomicFs.js';
import { assertAccountId } from './validators.js';
import { buildAccountStatePathExpr, type WslHostKeepalive } from './wslHost.js';
import { runWslScript } from './wslTransport.js';
import { AccountHelper, type HelperResponse } from './accountHelper.js';
import { SlotLock } from './slotLock.js';
import { AccountLogin } from './accountLogin.js';
export { SlotLock } from './slotLock.js';
export type { HelperResponse } from './accountHelper.js';

export interface SavedAccountMeta {
  id: string;
  email: string;
  alias?: string;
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
  private readonly helper: AccountHelper;
  private readonly login: AccountLogin;

  constructor(private readonly cfg: AccountStoreConfig) {
    this.accountsFile = path.join(cfg.dataDir, 'accounts.json');
    this.accounts = this.loadAccounts();
    this.helper = new AccountHelper(cfg);
    this.login = new AccountLogin(cfg, this, (tempId, email, mode) => this.rememberIdentity(tempId, email, mode));
  }

  dispose(): void { this.stopHelper(); this.login.dispose(); }
  private loadAccounts(): SavedAccountMeta[] {
    if (!fs.existsSync(this.accountsFile)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.accountsFile, 'utf8')) as { accounts?: SavedAccountMeta[] };
      return Array.isArray(raw.accounts) ? raw.accounts : [];
    } catch { return []; }
  }
  private saveAccounts(): void { atomicWriteJson(this.accountsFile, { version: 1, accounts: this.accounts }); }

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
  renameAccount(id: string, alias: string | null): void {
    if (!this.accounts.some((account) => account.id === id)) throw new Error('账号不存在');
    const next = this.accounts.map((account) => account.id === id ? { ...account, alias: alias || undefined } : account);
    atomicWriteJson(this.accountsFile, { version: 1, accounts: next });
    this.accounts = next;
  }

  getActiveAccountId(): string | null { return this.activeAccountId; }
  getPendingOAuth() { return this.login.getPendingOAuth(); }
  isOAuthInProgress() { return this.login.isOAuthInProgress(); }
  stopHelper() { this.helper.stopHelper(); }
  async callHelper<T = Record<string, unknown>>(
    op: string,
    args: string[] = [],
    inputBuf?: Buffer,
    timeoutMs = 45_000,
    dispatchGuard?: { check: () => boolean; onDispatch: () => void },
  ): Promise<HelperResponse<T>> {
    return this.helper.callHelper<T>(op, args, inputBuf, timeoutMs, dispatchGuard);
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

    if (res.ok !== true || res.error || typeof res.data?.has_token !== 'boolean') {
      this.activeAccountId = null;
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
      const rollback = await this.callHelper<{ removed_account_id?: string }>('rollback-add', []).catch(() => null);
      const id = rollback?.ok ? rollback.data?.removed_account_id : undefined;
      if (id && this.accounts.some((account) => account.id === id)) {
        const next = this.accounts.filter((account) => account.id !== id);
        atomicWriteJson(this.accountsFile, { version: 1, accounts: next });
        this.accounts = next;
      }
      return this.syncSlotStatus(depth + 1, Boolean(rollback?.ok));
    }

    const reportedId = res.data.matches ?? null;
    const hasToken = res.data.has_token;
    const known = this.accounts.filter((entry) => entry.id === reportedId);
    const slotEmail = typeof res.data.email === 'string' ? res.data.email : null;
    const matched = hasToken && known.length === 1 && (!slotEmail || known[0]!.email.toLowerCase() === slotEmail.toLowerCase())
      ? known[0]!.id : null;
    this.activeAccountId = matched;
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
    if (!res.ok) throw new Error(res.error?.detail || '清理旧版 token.json 失败');
  }
  async adoptCliAccount(): Promise<SavedAccountMeta> {
    return this.slotLock.acquireWrite(async () => {
      const tempId = `a${crypto.randomBytes(5).toString('hex')}`;
      const res = await this.callHelper<{ email?: string }>('adopt', [tempId]);
      if (!res.ok || !res.data?.email) throw new Error(res.error?.detail || '认领标准 colab-cli 账号失败');
      return this.rememberIdentity(tempId, res.data.email, 'adopt');
    });
  }
  private async commitLogin(tempId: string, email: string): Promise<SavedAccountMeta> {
    const now = Date.now();
    const existing = this.accounts.find((row) => row.email.toLowerCase() === email.toLowerCase());
    const account = { id: existing?.id ?? tempId, email, alias: existing?.alias, createdAt: existing?.createdAt ?? now, updatedAt: now };
    const previous = this.accounts;
    const next = existing ? previous.map((row) => row.id === account.id ? account : row) : [...previous, account];
    await this.ensureAccountStateDir(account.id, false);
    atomicWriteJson(this.accountsFile, { version: 1, accounts: next });
    try {
      const commit = await this.callHelper('commit-add', [tempId, account.id]);
      if (!commit.ok) throw new Error(commit.error?.detail || '未能提交账号登录');
    } catch (error) {
      atomicWriteJson(this.accountsFile, { version: 1, accounts: previous });
      throw error;
    }
    this.accounts = next;
    this.activeAccountId = account.id;
    return { ...account };
  }
  private async rememberIdentity(
    tempId: string, email: string, mode: 'adopt' | 'login' | 'backup',
  ): Promise<SavedAccountMeta> {
    if (typeof email !== 'string' || !email.trim()) throw new Error('无法核实账号身份');
    if (mode === 'login') return this.commitLogin(tempId, email);
    const now = Date.now();
    const existing = this.accounts.find((a) => a.email.toLowerCase() === email.toLowerCase());
    let finalId = tempId;
    let next: SavedAccountMeta[];
    if (existing) {
      const rebound = await this.callHelper<{ email?: string }>('adopt', [existing.id]);
      if (!rebound.ok || rebound.data?.email?.toLowerCase() !== email.toLowerCase()) {
        this.activeAccountId = null;
        await this.callHelper('remove', [tempId, existing.id]).catch(() => {});
        throw new Error('无法核实原账号身份');
      }
      const removed = await this.callHelper('remove', [tempId, existing.id]);
      if (!removed.ok) throw new Error('未能确认临时授权状态');
      finalId = existing.id;
      next = this.accounts.map((a) => (a.id === existing.id ? { ...a, updatedAt: now } : a));
    } else {
      next = [...this.accounts, { id: tempId, email, createdAt: now, updatedAt: now }];
    }
    atomicWriteJson(this.accountsFile, { version: 1, accounts: next });
    this.accounts = next;
    if (mode !== 'backup') {
      this.activeAccountId = finalId;
      await this.ensureAccountStateDir(finalId, mode === 'adopt');
    }
    return { ...this.accounts.find((a) => a.id === finalId)! };
  }

  startOAuthLogin(onCloseTunnels: () => Promise<void>, opts?: { forceReplaceUnadopted?: boolean; expectedAccountId?: string }) {
    const expectedEmail = opts?.expectedAccountId ? this.accounts.find((account) => account.id === opts.expectedAccountId)?.email : undefined;
    if (opts?.expectedAccountId && !expectedEmail) throw new Error('待重新授权的账号不存在');
    return this.login.startOAuthLogin(onCloseTunnels, { ...opts, expectedEmail });
  }
  submitOAuthCode(code: string) { return this.login.submitOAuthCode(code); }
  cancelOAuthLogin() { return this.login.cancelOAuthLogin(); }
  async switchAccount(targetId: string, onCloseTunnels: () => Promise<void>): Promise<SavedAccountMeta> {
    const target = this.accounts.find((a) => a.id === targetId || a.email === targetId);
    if (!target) throw new Error(`找不到账号：${targetId}`);
    return this.slotLock.acquireWrite(async () => {
      await onCloseTunnels();
      const res = await this.callHelper<{ email?: string }>('use', [target.id, ...this.accounts.map((a) => a.id)]);
      if (!res.ok || typeof res.data?.email !== 'string' || res.data.email.toLowerCase() !== target.email.toLowerCase()) {
        this.activeAccountId = null;
        throw new Error('账号切换后无法核实目标身份');
      }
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
    if (target.id === this.activeAccountId) throw new Error('不能移除当前活跃账号，请先切换至其他账号');
    if (hasLiveSessions) throw new Error('该账号仍有运行中的云端会话，请先停卡后再移除');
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
