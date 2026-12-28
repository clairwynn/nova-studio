import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PluginContext } from '@stelaxis/plugin-sdk';
import { validateRepoUrl } from './repoUrlGuard.js';

export { validateRepoUrl };

export const DEFAULT_REPO_URL = 'https://github.com/ostris/ai-toolkit.git';
export const DEFAULT_PINNED_REF = 'main';

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function validateGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    trimmed.includes('@{') ||
    trimmed.endsWith('.lock') ||
    trimmed.endsWith('/')
  ) {
    throw new Error(`非法的 Git 引用（分支/标签/Commit）：${ref}`);
  }
  return trimmed;
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const rand = crypto.randomBytes(6).toString('hex');
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

export interface VersionRollbackState {
  lastKnownGoodRef: string;
  lastInstallFailed: boolean;
  failedRef?: string;
  lastInstallError?: string;
  updatedAt: number;
}

export interface VersionInfoSummary {
  repoUrl: string;
  pinnedRef: string;
  mode: 'pinned' | 'branch';
}

export interface RollbackResult {
  ok: true;
  rolledBack: boolean;
  activeRef: string;
  lastKnownGoodRef: string;
  versionInfo: VersionInfoSummary;
}

export interface VersionRollbackStore {
  getRepoUrl(): string;
  getPinnedRef(): string;
  getLastKnownGoodRef(): string;
  getState(): VersionRollbackState;
  getVersionInfo(): VersionInfoSummary;
  setPinnedRef(ref: string): VersionInfoSummary;
  recordInstallResult(ok: boolean, ref?: string, error?: string): VersionRollbackState;
  rollbackToLastKnownGoodRef(): RollbackResult;
}

function trySafeRef(candidate: unknown): string | null {
  if (typeof candidate !== 'string') return null;
  try {
    return validateGitRef(candidate);
  } catch {
    return null;
  }
}

export function createVersionRollbackStore(ctx: PluginContext): VersionRollbackStore {
  const stateFile = path.join(ctx.dataDir, 'version-state.json');

  const getRepoUrl = (): string => {
    const raw = ctx.settings.get<string>('repoUrl', DEFAULT_REPO_URL);
    return (typeof raw === 'string' ? raw.trim() : '') || DEFAULT_REPO_URL;
  };

  const getPinnedRef = (): string => {
    const raw = ctx.settings.get<string>('pinnedRef', DEFAULT_PINNED_REF);
    return (typeof raw === 'string' ? raw.trim() : '') || DEFAULT_PINNED_REF;
  };

  const loadState = (): VersionRollbackState => {
    const fallbackGood =
      trySafeRef(ctx.settings.get<string>('lastKnownGoodRef', '')) ??
      trySafeRef(getPinnedRef()) ??
      DEFAULT_PINNED_REF;
    if (!fs.existsSync(stateFile)) {
      return { lastKnownGoodRef: fallbackGood, lastInstallFailed: false, updatedAt: Date.now() };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Partial<VersionRollbackState>;
      const good = trySafeRef(parsed.lastKnownGoodRef) ?? fallbackGood;
      const failedRef = trySafeRef(parsed.failedRef) ?? undefined;
      return {
        lastKnownGoodRef: good,
        lastInstallFailed: Boolean(parsed.lastInstallFailed),
        failedRef,
        lastInstallError:
          typeof parsed.lastInstallError === 'string' ? parsed.lastInstallError.slice(0, 240) : undefined,
        updatedAt:
          typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
            ? parsed.updatedAt
            : Date.now(),
      };
    } catch {
      return { lastKnownGoodRef: fallbackGood, lastInstallFailed: false, updatedAt: Date.now() };
    }
  };

  let state = loadState();
  const persist = (): void => {
    writeJsonAtomic(stateFile, state);
  };

  const getVersionInfo = (): VersionInfoSummary => {
    const ref = getPinnedRef();
    return {
      repoUrl: getRepoUrl(),
      pinnedRef: ref,
      mode: /^[0-9a-f]{7,40}$/i.test(ref) ? 'pinned' : 'branch',
    };
  };

  return {
    getRepoUrl,
    getPinnedRef,
    getLastKnownGoodRef: () => state.lastKnownGoodRef,
    getState: () => ({ ...state }),
    getVersionInfo,
    setPinnedRef(ref: string): VersionInfoSummary {
      const safeRef = validateGitRef(ref || DEFAULT_PINNED_REF);
      if (!fs.existsSync(stateFile)) {
        state = {
          lastKnownGoodRef: trySafeRef(getPinnedRef()) ?? DEFAULT_PINNED_REF,
          lastInstallFailed: false,
          updatedAt: Date.now(),
        };
      }
      ctx.settings.set('pinnedRef', safeRef);
      state = {
        ...state,
        lastInstallFailed: false,
        failedRef: undefined,
        lastInstallError: undefined,
        updatedAt: Date.now(),
      };
      persist();
      return getVersionInfo();
    },
    recordInstallResult(ok: boolean, ref?: string, error?: string): VersionRollbackState {
      const targetRef = validateGitRef(ref || getPinnedRef());
      if (ok) {
        state = { lastKnownGoodRef: targetRef, lastInstallFailed: false, updatedAt: Date.now() };
      } else {
        state = {
          lastKnownGoodRef: state.lastKnownGoodRef,
          lastInstallFailed: true,
          failedRef: targetRef,
          lastInstallError: typeof error === 'string' ? error.slice(0, 240) : undefined,
          updatedAt: Date.now(),
        };
      }
      persist();
      return { ...state };
    },
    rollbackToLastKnownGoodRef(): RollbackResult {
      const goodRef = validateGitRef(state.lastKnownGoodRef);
      const prevRef = getPinnedRef();
      const wasFailed = state.lastInstallFailed;
      ctx.settings.set('pinnedRef', goodRef);
      state = { lastKnownGoodRef: goodRef, lastInstallFailed: false, updatedAt: Date.now() };
      persist();
      return {
        ok: true,
        rolledBack: prevRef !== goodRef || wasFailed,
        activeRef: goodRef,
        lastKnownGoodRef: goodRef,
        versionInfo: getVersionInfo(),
      };
    },
  };
}
