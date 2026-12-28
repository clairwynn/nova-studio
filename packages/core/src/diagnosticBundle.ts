import AdmZip from 'adm-zip';
import os from 'node:os';
import type { LocalComputeTools, PluginDescriptor } from '@stelaxis/plugin-sdk';
import type { StelaxisDatabase } from './db/database.js';

export interface DesktopEnvironment extends LocalComputeTools {
  version: string;
  node: string;
  dataWritable: boolean;
  freeBytes: number | null;
  providerActive: boolean;
}

const cleanVersion = (s: string) => /^\d{1,8}\.\d{1,8}\.\d{1,8}(?:\.\d{1,8})?(?=$|[-+])/.exec(s)?.[0] ?? null;
const flags = (v: unknown) => typeof v === 'boolean' ? v : null;
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
const oneOf = (value: unknown, options: string[]) => typeof value === 'string' && options.includes(value) ? value : 'other';

function category(message: unknown) {
  if (typeof message !== 'string') return 'other';
  if (/out of memory|\bOOM\b|内存不足|显存不足/i.test(message)) return 'memory';
  if (/\bNaN\b|数值异常|梯度爆炸/i.test(message)) return 'numerical';
  if (/timeout|timed out|超时/i.test(message)) return 'timeout';
  if (/disconnect|断线|掉卡|连接中断/i.test(message)) return 'connection';
  if (/校验|checksum|sha-?256/i.test(message)) return 'integrity';
  if (/quota|balance|额度|余额/i.test(message)) return 'quota';
  if (/permission|forbidden|权限/i.test(message)) return 'permission';
  if (/ENOSPC|no space|磁盘不足/i.test(message)) return 'disk';
  if (/checkpoint|断点|恢复|保存/i.test(message)) return 'checkpoint';
  if (/deliver|artifact|交付|归档/i.test(message)) return 'delivery';
  return 'other';
}

// Export an allowlisted projection. Free text may contain an unlabelled secret,
// an account name or a file path in any language, even inside an error message.
export function diagnosticBundle(db: StelaxisDatabase, plugins: readonly PluginDescriptor[], env: DesktopEnvironment) {
  const archive = new AdmZip();
  const add = (name: string, value: unknown) => {
    archive.addFile(name, Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8'));
  };
  add('system.json', {
    schema: 1, version: cleanVersion(env.version), node: cleanVersion(env.node),
    platform: process.platform, os: cleanVersion(os.release()), arch: process.arch,
    dataWritable: flags(env.dataWritable), freeBytes: count(env.freeBytes),
    providerActive: flags(env.providerActive), wsl2: flags(env.wsl2), colabCli: flags(env.colabCli),
  });
  const names = new Map<string,string>();
  add('plugins.json', plugins.map((item, i) => {
    const raw = item.manifest.id;
    const id = item.sourceType === 'builtin' && /^stelaxis\.[a-z-]{2,48}$/.test(raw) ? raw : 'extension-' + (i + 1);
    names.set(raw,id);
    return {
      id, version: cleanVersion(item.manifest.version), api: oneOf(item.manifest.apiVersion, ['1','2','3']),
      status: oneOf(item.status, ['active','disabled','error']), enabled: flags(item.enabled),
    };
  }));
  const rows = db.db.prepare(
    'SELECT e.run_id,e.seq,e.created_at,e.level,e.step,substr(e.message,1,2048) AS excerpt,r.plugin_id,r.kind ' +
    'FROM run_events e JOIN runs r ON r.id=e.run_id ORDER BY e.id DESC LIMIT 100',
  ).all();
  const runs = new Map<string,number>();
  add('events.json', rows.reverse().map(row => {
    const key = String(row.run_id);
    if (!runs.has(key)) runs.set(key,runs.size+1);
    return {
      run: runs.get(key), plugin: names.get(String(row.plugin_id)) ?? 'unknown',
      kind: oneOf(row.kind, ['train','comfyui','workload']),
      seq: count(row.seq), at: count(row.created_at), step: count(row.step),
      level: oneOf(row.level, ['info','metric','warn','error']), event: category(row.excerpt),
    };
  }));
  return archive.toBuffer();
}
