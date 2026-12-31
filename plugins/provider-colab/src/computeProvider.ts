import { VALID_GPU_TIERS, type ComputeProvider, type ComputeSession, type PluginContext } from '@stelaxis/plugin-sdk';
import { getFallbackRateCuPerHour } from './usageMath.js';
import { conservativeVramMib } from './allocationPolicy.js';
import type { ColabDriver } from './driverTypes.js';
import { ColabLedgerStore } from './ledger.js';
import { protectsSession } from './sessionProtection.js';
import { withLockOwners } from './sessionOwnership.js';
import { ComputeSessionChangedError } from './costGuard.js';
import { formatPendingAllocationBlockError, listPendingAllocations, type PendingAllocationRecord } from './pendingAllocStore.js';
import { isExplicitNonG4Hardware, isG4Tier } from './provisionerGuards.js';

export const G4_AUTO_RELEASE_PROTECTED_CODE = 'G4_AUTO_RELEASE_PROTECTED';

export class G4ReleaseProtectedError extends Error {
  readonly code = G4_AUTO_RELEASE_PROTECTED_CODE;
  readonly sessionName: string;
  readonly endpoint?: string;
  readonly accountId?: string;
  constructor(session: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId' | 'hardware' | 'gpuName'>) {
    const label = session.endpoint ? `${session.name}（${session.endpoint}）` : session.name;
    super(`已拦截 G4 会话 ${label} 的停卡请求，会话将保持连接`);
    this.name = 'G4ReleaseProtectedError';
    this.sessionName = session.name;
    this.endpoint = session.endpoint;
    this.accountId = session.accountId;
  }
}

type ReleaseSessionRef = Pick<ComputeSession, 'name' | 'endpoint' | 'accountId' | 'hardware' | 'gpuName'>;

function findMatchingPendingForRelease(ledger: ColabLedgerStore, session: ReleaseSessionRef, allowUnknownG4: boolean): PendingAllocationRecord | null {
  const accId = session.accountId?.trim() || undefined, ep = session.endpoint?.trim() || undefined, name = session.name?.trim() || undefined;
  if (!ep && !name) return null;
  let fallbackUnknownG4: PendingAllocationRecord | null = null;
  const all = listPendingAllocations(ledger);
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const p = all[i]!;
    if (accId && p.accountId !== accId) continue;
    if ((ep && p.endpoint === ep) || (name && (p.sessionName === name || p.endpoint === name))) return p;
    if (allowUnknownG4 && !fallbackUnknownG4 && p.endpoint === null && isG4Tier(p.hardware)) fallbackUnknownG4 = p;
  }
  return fallbackUnknownG4;
}

function inspectPersistedReleaseGuard(session: ReleaseSessionRef, dataDir?: string) {
  const unknown = { isG4: false, pending: null, blocked: true };
  if (!dataDir) return unknown;
  try {
    const ledger = new ColabLedgerStore(dataDir);
    const accId = session.accountId?.trim() || undefined;
    const keys = [session.endpoint?.trim(), session.name?.trim()].filter((key): key is string => Boolean(key));
    const rows = ledger.listManaged().filter((entry) =>
      keys.includes(entry.endpoint) || ((!accId || entry.accountId === accId) && keys.includes(entry.name)));
    const pending = findMatchingPendingForRelease(ledger, session, !rows.length && !isExplicitNonG4Hardware(session.hardware, session.gpuName));
    const isG4 = rows.some((entry) => isG4Tier(entry.hardware, entry.gpuName)) || Boolean(pending && isG4Tier(pending.hardware));
    const row = rows[0];
    const blocked = rows.length !== 1 || !row || protectsSession(row) || row.name !== session.name ||
      row.accountId !== accId || !row.endpoint || row.endpoint !== session.endpoint;
    return { isG4, pending, blocked };
  } catch { return unknown; }
}

export function isProtectedG4ReleaseSession(session: ReleaseSessionRef, dataDir?: string): boolean {
  if (isG4Tier(session.hardware, session.gpuName)) return true;
  return inspectPersistedReleaseGuard(session, dataDir).isG4;
}

export function createColabComputeProvider(
  ctx: Pick<PluginContext, 'pluginId' | 'events'> & Partial<Pick<PluginContext, 'runs'>> & { dataDir?: string },
  driver: ColabDriver,
): ComputeProvider {
  return {
    id: ctx.pluginId,
    displayName: 'Google Colab（Stelaxis原生引擎）',
    supportsAccountBoundAcquire: true,
    fallbackVramMib: conservativeVramMib,
    get defaultMinVramMib() { return driver.getDefaults?.()?.minVramMib; },
    largerTierVramMib: Object.freeze({ A100: 80 * 1024 }),
    getReferenceRateCuPerHour: (hardware, highMem = false, vramMib) =>
      VALID_GPU_TIERS.includes(hardware) ? getFallbackRateCuPerHour(hardware, highMem, vramMib, () => null) : null,
    listPendingAllocations: driver.listPendingAllocations?.bind(driver),
    getOverview: async (o) => {
      const knownEmpty = driver.getKnownEmptySessionsOverview?.();
      const overview = knownEmpty || await driver.getOverview(Boolean(o?.bypassCache));
      return withLockOwners(ctx, { ...overview, pendingAllocations: driver.listPendingAllocations?.() });
    },
    switchAccount: async (accountId) => {
      try {
        const acc = await driver.switchAccount(accountId);
        return { ok: true, message: `已切换至账号 ${acc.email}` };
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
    },
    checkHealth: () => driver.checkHealth(),
    acquire: (req, onEvent, signal) => driver.acquire(req, onEvent, signal),
    completeStartup: driver.completeStartup?.bind(driver),
    releaseConfirmedSession: driver.stopConfirmedSession ? async (request) => {
      const { session } = request;
      const persisted = inspectPersistedReleaseGuard(session, ctx.dataDir);
      if (session.unmanaged || session.reused || isG4Tier(session.hardware, session.gpuName) || persisted.isG4 || persisted.blocked || persisted.pending) {
        throw new ComputeSessionChangedError();
      }
      await driver.stopConfirmedSession!(request);
    } : undefined,
    release: async (session) => {
      const persisted = inspectPersistedReleaseGuard(session, ctx.dataDir);
      if (isG4Tier(session.hardware, session.gpuName) || persisted.isG4) {
        const err = new G4ReleaseProtectedError(session);
        ctx.events.emit({ type: 'notification', level: 'warning', title: `已拦截 G4 自动释放：${session.name}`, body: err.message });
        throw err;
      }
      if (persisted.pending) {
        const msg = formatPendingAllocationBlockError(persisted.pending, session.accountId);
        ctx.events.emit({ type: 'notification', level: 'warning', title: `已拦截待核清会话自动释放：${session.name}`, body: msg });
        throw new Error(msg);
      }
      const hostHold = ctx.runs?.getSessionReleaseHold?.(session);
      if (protectsSession(session) || persisted.blocked || session.status !== 'running' ||
          session.releaseHold || (hostHold && hostHold !== 'busy')) {
        throw new ComputeSessionChangedError();
      }
      return driver.stopSession(session, 'automatic');
    },
    extend: async (session) => {
      if (protectsSession(session)) return { ok: true, message: '受保护会话不启用自动停卡' };
      const res = await driver.extendSession(session.endpoint || session.name, session.accountId, undefined, 'sliding');
      return { ok: res.ok, message: res.message };
    },
    exec: (session, script, opts) => driver.exec(session, script, opts, 'bash'),
    uploadFile: (s, l, r, t) => driver.uploadFile(s, l, r, t),
    downloadFile: (s, r, l, t) => driver.downloadFile(s, r, l, t),
    packAndUploadDir: (s, l, r, t) => driver.packAndUploadDir(s, l, r, t),
    downloadAndExtractDir: (s, r, l, t) => driver.downloadAndExtractDir(s, r, l, t),
    mountStorage: (s, req, hooks) => driver.mountStorage(s, req, hooks),
    openPortForward: (s, rp, lp, hp) => driver.openPortForward(s, rp, lp, hp),
    closePortForward: (lp) => driver.closePortForward(lp),
  };
}
