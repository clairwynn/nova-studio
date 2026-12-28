import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const workspace = fs.realpathSync(fileURLToPath(new URL('../..', import.meta.url)));

export function argumentsFor(input, flags) {
  const args = input[0] === '--' ? input.slice(1) : [...input];
  const parsed = { positionals: [] };
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith('--')) {
      parsed.positionals.push(token);
      continue;
    }
    const opt = token.slice(2);
    if (!Object.hasOwn(flags, opt) || Object.hasOwn(parsed, opt)) throw new Error('不支持或重复参数: ' + token);
    if (flags[opt] === 'boolean') parsed[opt] = true;
    else {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error('缺少参数值: ' + token);
      parsed[opt] = value;
    }
  }
  return parsed;
}

export function fail(error, json) {
  const message = error?.code && /^[A-Z]+$/.test(error.code)
    ? '读取工具或插件文件失败 (' + error.code + ')' : String(error?.message || error);
  if (json) console.log(JSON.stringify({ ok: false, error: message }));
  else console.error(message);
  process.exitCode = 1;
}

function sandboxEnv(sandbox) {
  const env = {
    HOME: sandbox, USERPROFILE: sandbox, APPDATA: sandbox, LOCALAPPDATA: sandbox,
    TEMP: sandbox, TMP: sandbox, TMPDIR: sandbox, STELAXIS_DISABLE_OS_OPEN: '1',
    CI: 'true', NO_COLOR: '1',
  };
  for (const key of ['SystemRoot', 'windir', 'ComSpec']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

const worker = fileURLToPath(new URL('./plugin-contract-worker.mjs', import.meta.url));

export function verifyLifecycle(pack, official) {
  const tempRoot = fs.realpathSync(os.tmpdir());
  const scratch = fs.mkdtempSync(path.join(tempRoot, 'stelaxis-p19-verify-'));
  if (path.dirname(fs.realpathSync(scratch)) !== tempRoot) throw new Error('离线验证目录必须在临时根内');
  try {
    const source = path.join(scratch, 'source');
    for (const [key, data] of pack.files) {
      const dest = path.join(source, key);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data, { flag: 'wx' });
    }
    const child = spawnSync(process.execPath, [
      '--permission', '--disable-proto=throw',
      '--allow-fs-read=' + workspace, '--allow-fs-read=' + scratch, '--allow-fs-write=' + scratch,
      worker, scratch, source, pack.manifest.id, official,
    ], {
      cwd: scratch, env: sandboxEnv(scratch), windowsHide: true, timeout: 42_000,
      encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    });
    if (child.error?.code === 'ETIMEDOUT') throw new Error('离线契约验证超时');
    if (child.error || child.signal) throw new Error('无法完成隔离的插件运行验证');
    const lines = child.stdout?.split(/\r?\n/u).filter((line) => line.startsWith('STELAXIS_CONTRACT ')) ?? [];
    if (lines.length !== 1) throw new Error('离线验证进程未返回完整结论');
    const result = JSON.parse(lines[0].slice('STELAXIS_CONTRACT '.length));
    if (child.status !== 0 || !result.ok) throw new Error(result.error || '离线契约验证失败');
    return result.result;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
