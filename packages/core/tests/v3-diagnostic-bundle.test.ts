import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { expect,it } from 'vitest';
import type { PluginDescriptor } from '@stelaxis/plugin-sdk';
import { StelaxisDatabase } from '../src/db/database.js';
import { diagnosticBundle, diagnosticBundleWithLogs } from '../src/diagnosticBundle.js';

it('exports bounded, typed diagnostics without paths, custom IDs, account data or log text', () => {
  const db = new StelaxisDatabase(':memory:');
  try {
    const external = 'private.author';
    db.db.prepare('INSERT INTO runs (id,plugin_id,kind,title,status,provider_id,started_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run('name-007',external,'train','private title','completed','private.user',11,22);
    const line = '邮箱 hidden@example.invalid Cookie=body-private D:\\Users\\小测试\\图集 '+
      'Bearer' + ' synthetic-secret ' + '/home/hidden-user/.config/token';
    const insert = db.db.prepare('INSERT INTO run_events (run_id,seq,level,message,step,created_at) VALUES(?,?,?,?,?,?)');
    for (let i=1; i<=101; i++) insert.run('name-007',i,i===101?'error':'info',line+(i===101?' OOM':''),i,100+i);
    const plugins = [{
      manifest:{ id:external,version:'1.2.3-hidden-user',apiVersion:'3' }, status:'active',enabled:true,sourceType:'user',
    } as PluginDescriptor];
    const bytes = diagnosticBundle(db,plugins,{node:'24.21.0',version:'3.0.0',wsl2:null,colabCli:false,
      dataWritable:true,providerActive:true,freeBytes:0});
    const archive = new AdmZip(bytes);
    expect(archive.getEntries().map(e=>e.entryName).sort()).toEqual(['events.json','plugins.json','system.json']);
    const all = archive.getEntries().map(e=>archive.readAsText(e)).join('\n');
    expect(all).not.toMatch(/private|@|hidden|cookie|小测试|users|D:|bearer|secret|name-007|\/home/i);
    const list = JSON.parse(archive.readAsText('events.json')) as Array<Record<string,unknown>>;
    expect(list).toHaveLength(100);
    expect(list[0]?.seq).toBe(2);
    expect(list.at(-1)).toMatchObject({at:201,seq:101,level:'error',step:101,event:'memory',plugin:'extension-1'});
    expect(JSON.parse(archive.readAsText('system.json'))).toMatchObject({wsl2:null,colabCli:false,freeBytes:0});
    expect(JSON.parse(archive.readAsText('plugins.json'))[0]).toMatchObject({version:'1.2.3',enabled:true});
  } finally { db.close(); }
});

it('includes only recognized log facts in the asynchronous archive', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stelaxis-log-tail-fixture-'));
  const db = new StelaxisDatabase(':memory:');
  const kernel = path.join(root, 'kernel.log');
  try {
    await fs.writeFile(kernel, Array.from({ length: 510 }, (_, i) =>
      JSON.stringify({
        at: i, level: 'error', code: 'SQLITE_BUSY',
        summary: 'private.path@example.invalid', token: 'local-private-fixture',
      })
    ).join('\n') + '\n');
    const bytes = await diagnosticBundleWithLogs(db, [], {
      node: '24.21.0', version: '3.0.0', wsl2: null, colabCli: false,
      dataWritable: true, providerActive: false, freeBytes: null,
    }, { kernel, server: path.join(root, 'missing.log') });
    const archive = new AdmZip(bytes);
    const text = archive.readAsText('kernel-log.json');
    expect(text).not.toMatch(/private|example|token/);
    const logs = JSON.parse(text) as Array<{ at: number; code: string }>;
    expect(logs).toHaveLength(500);
    expect(logs[0]).toMatchObject({ at: 10, code: 'SQLITE_BUSY' });
    expect(logs.at(-1)).toMatchObject({ at: 509, code: 'SQLITE_BUSY' });
    expect(archive.readAsText('server-log.json')).toBe('[]');
  } finally {
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
