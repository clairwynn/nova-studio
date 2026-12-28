import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ControlApiDeps } from './controlApi.js';

export function checkExternalControlPermission(opts: {
  expectedToken: string;
  authHeader: string | undefined;
  controlEnabled: boolean;
  changesEnabled: boolean;
  mutating: boolean;
}): { ok: true } | { ok: false; status: number; code: string; message: string } {
  const provided = opts.authHeader?.startsWith('Bearer ') ? opts.authHeader.slice(7).trim() : '';
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(opts.expectedToken, 'utf8');
  if (!provided || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, status: 401, code: 'unauthorized', message: '缺少或无效的本机控制令牌 (Bearer Token)' };
  }
  if (!opts.controlEnabled) {
    return {
      ok: false,
      status: 403,
      code: 'control_not_allowed',
      message: '请先在 Stelaxis 的「设置」中开启「允许外部 CLI / MCP 控制（只读）」',
    };
  }
  if (opts.mutating && !opts.changesEnabled) {
    return {
      ok: false,
      status: 403,
      code: 'changes_not_allowed',
      message: '请先在 Stelaxis 的「设置」中开启「允许外部 CLI / MCP 修改（开卡/停卡/执行）」',
    };
  }
  return { ok: true };
}

export function createControlAccess(deps: Pick<ControlApiDeps, 'db' | 'dataDir' | 'launchId'>) {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenFile = path.join(deps.dataDir, 'control-token.json');
  let published = false;

  // Both publish and removal use the data directory's SQLite writer lock. This
  // keeps an older process from unlinking a newer owner's atomically replaced file.
  const withTokenFileLock = (update: () => void) => {
    deps.db.db.exec('BEGIN IMMEDIATE');
    try {
      update();
      deps.db.db.exec('COMMIT');
    } catch (err) {
      try { deps.db.db.exec('ROLLBACK'); } catch { /* keep the original error */ }
      throw err;
    }
  };

  const publishTokenFile = (port?: number) => {
    const listenPort = port ?? Number(process.env.STELAXIS_PORT || process.env.PORT || 8675);
    fs.mkdirSync(deps.dataDir, { recursive: true });
    const temporary = path.join(deps.dataDir, '.control-token-' + crypto.randomUUID());
    try {
      const owner = { token, port: listenPort, pid: process.pid, launchId: deps.launchId };
      fs.writeFileSync(temporary, JSON.stringify(owner, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      withTokenFileLock(() => fs.renameSync(temporary, tokenFile));
      published = true;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  };

  const cleanup = () => {
    if (!published) return;
    try {
      withTokenFileLock(() => {
        if (!fs.existsSync(tokenFile)) return;
        const meta = JSON.parse(fs.readFileSync(tokenFile, 'utf8')) as { pid?: number; token?: string; launchId?: string };
        if (meta.pid === process.pid && meta.launchId === deps.launchId && meta.token === token) {
          fs.unlinkSync(tokenFile);
        }
      });
    } catch {
      // A stale file will be replaced on the next successful launch.
    }
  };
  return { tokenFile, token, publishTokenFile, cleanup };
}
