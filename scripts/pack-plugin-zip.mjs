#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import * as core from '../packages/core/dist/index.js';
import { packDirectory, packGroup } from './lib/plugin-package.mjs';
import { argumentsFor, fail } from './lib/plugin-tool-cli.mjs';

const args = process.argv.slice(2);
const usage = '用法 pnpm plugin:pack [--] --dir <插件目录> --out <文件.zip> [--json]\n'
  + '或者使用 --group <分组> --root <插件父目录> --out <集合.zip>';
try {
  const opts = argumentsFor(args, {
    dir: 'value', root: 'value', group: 'value', out: 'value', json: 'boolean', help: 'boolean',
  });
  if (opts.help) {
    console.log(usage);
  } else {
    const directory = opts.dir ?? opts.positionals[0];
    if (!opts.out || !opts.out.toLowerCase().endsWith('.zip') || opts.positionals.length > (opts.dir ? 0 : 1)
        || (opts.group ? !opts.root || directory : !directory || opts.root)) {
      throw new Error(usage);
    }
    const output = path.resolve(opts.out);
    if (fs.existsSync(output)) throw new Error('输出文件已存在');
    const pack = opts.group ? packGroup(path.resolve(opts.root), opts.group, core) : packDirectory(path.resolve(directory));
    // All validation completes before reserving the output. Exclusive creation
    // also protects against an output appearing while the archive was built.
    let reserved = false;
    try {
      const fd = fs.openSync(output, 'wx');
      reserved = true;
      try { fs.writeFileSync(fd, pack.buffer); } finally { fs.closeSync(fd); }
    } catch (error) {
      if (reserved) fs.rmSync(output, { force: true });
      throw error;
    }
    const report = { ok: true, output, bytes: pack.buffer.length, plugins: pack.ids, files: pack.files };
    if (opts.json) console.log(JSON.stringify(report));
    else console.log('打包完成: ' + output + ' (' + report.bytes + ' 字节)');
  }
} catch (error) {
  fail(error, args.includes('--json'));
}
