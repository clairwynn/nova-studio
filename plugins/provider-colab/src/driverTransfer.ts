import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ComputeSession,
  ExecOptions,
  ExecResult,
  InteractiveAuthHooks,
  MountStorageRequest,
  MountStorageResult,
  TransferOptions,
} from '@stelaxis/plugin-sdk';
import type { AccountStore } from './accountStore.js';
import { mountDriveNative } from './driveMount.js';
import type { ColabExecRunner } from './execRunner.js';
import type { ColabLedgerStore } from './ledger.js';
import type { WslHostKeepalive } from './wslHost.js';
import {
  downloadFileSmart,
  extractPaxTarToDir,
  packDirToPaxTar,
  shellQuote,
  uploadFileSmart,
} from './wslTransport.js';

export interface DriverTransferDeps {
  pluginRootDir: string;
  getDistro: () => string;
  getColabPath: () => string;
  getPythonPath: () => string;
  getEffectiveProxyUrl: () => string;
  keepalive: WslHostKeepalive;
  accounts: AccountStore;
  ledger: ColabLedgerStore;
  execRunner: ColabExecRunner;
  onChanged: () => void;
  execSession: (session: ComputeSession, script: string, opts?: ExecOptions) => Promise<ExecResult>;
}

export async function runUploadFile(
  deps: DriverTransferDeps,
  session: ComputeSession,
  accountId: string,
  localPath: string,
  remotePath: string,
  transfer?: TransferOptions,
): Promise<void> {
  await deps.keepalive.ensure(deps.getDistro());
  return uploadFileSmart({
    distro: deps.getDistro(),
    sessionName: session.name,
    accountId,
    colabPath: deps.getColabPath(),
    proxyUrl: deps.getEffectiveProxyUrl(),
    localPath,
    remotePath,
    transfer,
    withSlotRead: (fn) => deps.accounts.slotLock.acquireRead(fn),
    runRemoteBash: (s, t, ignoreCancel) =>
      deps.execSession(session, s, { timeoutMs: t, signal: ignoreCancel ? undefined : transfer?.signal, ignoreCancel }),
  });
}

export async function runDownloadFile(
  deps: DriverTransferDeps,
  session: ComputeSession,
  accountId: string,
  remotePath: string,
  localPath: string,
  transfer?: TransferOptions,
): Promise<void> {
  await deps.keepalive.ensure(deps.getDistro());
  return downloadFileSmart({
    distro: deps.getDistro(),
    sessionName: session.name,
    accountId,
    colabPath: deps.getColabPath(),
    proxyUrl: deps.getEffectiveProxyUrl(),
    remotePath,
    localPath,
    transfer,
    withSlotRead: (fn) => deps.accounts.slotLock.acquireRead(fn),
    runRemoteBash: (s, t, ignoreCancel) =>
      deps.execSession(session, s, { timeoutMs: t, signal: ignoreCancel ? undefined : transfer?.signal, ignoreCancel }),
  });
}

export async function runPackAndUploadDir(
  deps: DriverTransferDeps,
  session: ComputeSession,
  accountId: string,
  localDir: string,
  remoteDir: string,
  transfer?: TransferOptions,
): Promise<{ fileCount: number; archiveBytes: number }> {
  const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpTar = path.join(os.tmpdir(), `stelaxis-dir-${id}.tar`);
  const remoteTar = `/content/_dir_${id}.tar`;
  let uploaded = false;
  try {
    await packDirToPaxTar(deps.getDistro(), localDir, tmpTar, transfer?.signal, transfer?.datasetOnly, transfer?.captionExt);
    const archiveBytes = fs.statSync(tmpTar).size;
    await runUploadFile(deps, session, accountId, tmpTar, remoteTar, transfer);
    uploaded = true;
    const unpack = await deps.execSession(
      session,
      `set -euo pipefail\nmkdir -p ${shellQuote(remoteDir)}\ntar -xf ${shellQuote(remoteTar)} -C ${shellQuote(remoteDir)}\nrm -f ${shellQuote(remoteTar)}\nfind ${shellQuote(remoteDir)} -type f | wc -l`,
      { timeoutMs: 180_000, signal: transfer?.signal },
    );
    if (!unpack.ok) throw new Error(unpack.error || unpack.stderr || '远端解压数据集失败');
    uploaded = false;
    const fileCount = Number(unpack.stdout.trim().split(/\s+/).pop() || 0);
    return { fileCount, archiveBytes };
  } finally {
    fs.rmSync(tmpTar, { force: true });
    if (uploaded) {
      await deps.execSession(session, `rm -f ${shellQuote(remoteTar)}`, { timeoutMs: 30_000, ignoreCancel: true }).catch(() => {});
    }
  }
}

export async function runDownloadAndExtractDir(
  deps: DriverTransferDeps,
  session: ComputeSession,
  accountId: string,
  remoteDir: string,
  localDir: string,
  transfer?: TransferOptions,
): Promise<{ downloadedBytes: number; fileCount: number }> {
  const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const remoteTar = `/content/_out_${id}.tar`;
  const tmpTar = path.join(os.tmpdir(), `stelaxis-out-${id}.tar`);
  let createdRemote = false;
  try {
    const pack = await deps.execSession(
      session,
      `set -euo pipefail\ntar --format=pax -cf ${shellQuote(remoteTar)} -C ${shellQuote(remoteDir)} .`,
      { timeoutMs: 300_000, signal: transfer?.signal },
    );
    if (!pack.ok) throw new Error(pack.error || '远端打包产物失败');
    createdRemote = true;
    await runDownloadFile(deps, session, accountId, remoteTar, tmpTar, transfer);
    const downloadedBytes = fs.statSync(tmpTar).size;
    const { fileCount } = await extractPaxTarToDir(deps.getDistro(), tmpTar, localDir, transfer?.signal);
    return { downloadedBytes, fileCount };
  } finally {
    fs.rmSync(tmpTar, { force: true });
    if (createdRemote) {
      await deps.execSession(session, `rm -f ${shellQuote(remoteTar)}`, { timeoutMs: 30_000, ignoreCancel: true }).catch(() => {});
    }
  }
}

export async function runMountStorage(
  deps: DriverTransferDeps,
  session: ComputeSession,
  accountId: string,
  req: MountStorageRequest,
  hooks: InteractiveAuthHooks,
): Promise<MountStorageResult> {
  const maxAttempts = req.maxAttempts ?? 3;
  let lastErr = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (hooks.signal?.aborted) return { ok: false, mountPath: '/content/drive', error: 'Drive 挂载已取消' };
    hooks.onLog(attempt === 1 ? '[*] 正在挂载 Google Drive...' : `[*] 第 ${attempt}/${maxAttempts} 次重试挂载 Drive...`);
    const res = await mountDriveNative({
      distro: deps.getDistro(),
      pluginRootDir: deps.pluginRootDir,
      sessionName: session.name,
      accountId,
      accountEmail: session.accountEmail,
      colabPath: deps.getColabPath(),
      pythonPath: deps.getPythonPath(),
      proxyUrl: deps.getEffectiveProxyUrl(),
      slotLock: deps.accounts.slotLock,
      keepalive: deps.keepalive,
      execRunner: deps.execRunner,
      hooks,
    });
    if (res.ok) {
      deps.ledger.patchManaged(session.endpoint || session.name, { driveMounted: true }, accountId);
      deps.onChanged();
      return res;
    }
    lastErr = res.error || 'Drive 挂载失败';
    if (res.cancelled || hooks.signal?.aborted) break;
    hooks.onLog(`[!] 第 ${attempt}/${maxAttempts} 次挂载失败：${lastErr}`);
  }
  return { ok: false, mountPath: '/content/drive', error: lastErr || 'Drive 挂载已取消' };
}
