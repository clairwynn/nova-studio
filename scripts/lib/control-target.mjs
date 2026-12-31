import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class ControlClientError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function publicControlError(error) {
  if (error instanceof ControlClientError) return { code: error.code, message: error.message };
  return { code: 'connection_failed', message: '无法连接 Stelaxis 控制接口' };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function controlOwner() {
  const explicit = process.env.STELAXIS_DATA_DIR;
  const dirs = explicit ? [path.resolve(explicit)] : [path.resolve(scriptsDir, '../data')];
  if (!explicit && process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'app.stelaxis.desktop.candidate31', 'data'));

  let invalid = false;
  for (const dir of dirs) {
    let owner;
    try {
      owner = JSON.parse(fs.readFileSync(path.join(dir, 'control-token.json'), 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT') invalid = true;
      continue;
    }
    if (typeof owner?.token !== 'string' || !/^[a-f0-9]{64}$/.test(owner.token)
        || typeof owner.launchId !== 'string' || !/^[a-f0-9]{32}$/.test(owner.launchId)
        || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || owner.pid > 0x7fffffff
        || !Number.isInteger(owner.port) || owner.port < 1 || owner.port > 65535) {
      invalid = true;
      continue;
    }
    if (isPidAlive(owner.pid)) return owner;
  }
  if (invalid) throw new ControlClientError('invalid_token_file', '控制令牌文件缺少有效的运行实例标记');
  throw new ControlClientError('not_running', 'Stelaxis 未运行');
}

export async function requestControl(endpoint, { method, body, timeoutMs }) {
  const owner = controlOwner();
  const target = 'http://127.0.0.1:' + owner.port;
  let health;
  try {
    const response = await fetch(target + '/api/core/health', {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(2500),
    });
    if (response.ok) health = await response.json();
  } catch {
    // A failed probe conveys no identity.
  }
  if (health?.ok !== true || health.instance?.protocol !== 1
      || health.instance.pid !== owner.pid || health.instance.launchId !== owner.launchId) {
    throw new ControlClientError('target_unverified', '无法确认本机 Stelaxis 运行实例');
  }

  const response = await fetch(target + '/api/control/' + endpoint, {
    method,
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Authorization: 'Bearer ' + owner.token,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await response.text();
  return {
    ok: response.ok,
    status: response.status,
    text: raw.replaceAll(owner.token, '[redacted]').replaceAll(owner.launchId, '[redacted]'),
  };
}
