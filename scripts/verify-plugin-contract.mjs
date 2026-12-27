#!/usr/bin/env node
import path from 'node:path';
import * as core from '../packages/core/dist/index.js';
import { inspectInput } from './lib/plugin-package.mjs';
import { argumentsFor, fail, verifyLifecycle } from './lib/plugin-tool-cli.mjs';

const args = process.argv.slice(2);
const usage = '用法 pnpm plugin:verify [--] <插件目录或 ZIP> [--official none|all] [--json]';
try {
  const opts = argumentsFor(args, { dir: 'value', official: 'value', json: 'boolean', help: 'boolean' });
  if (opts.help) {
    console.log(usage);
  } else {
    const input = opts.dir ?? opts.positionals[0];
    const official = opts.official ?? 'none';
    if (!input || opts.positionals.length > (opts.dir ? 0 : 1) || !['none', 'all'].includes(official)) {
      throw new Error(usage);
    }
    const { packs, kind } = inspectInput(path.resolve(input), core);
    const report = {
      ok: true, kind, official,
      plugins: packs.map((pack) => ({
        id: pack.manifest.id, version: pack.manifest.version, apiVersion: pack.manifest.apiVersion,
        group: core.resolvePluginGroup(pack.manifest), files: [...pack.files.keys()].sort(),
        ...verifyLifecycle(pack, official),
      })),
    };
    if (opts.json) console.log(JSON.stringify(report));
    else for (const plugin of report.plugins) console.log('验证通过: ' + plugin.id + '@' + plugin.version);
  }
} catch (error) {
  fail(error, args.includes('--json'));
}
