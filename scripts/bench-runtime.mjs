#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { coldSample, stressSample } from './lib/runtime-bench-measure.mjs';
import { collisionSample, restartSample } from './lib/runtime-bench-ownership.mjs';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const usage = 'node scripts/bench-runtime.mjs [--runtime <staged runtime>] [--out <report.json>] [--node <node>] [--samples <at least 5>] [--probe]';
const minimumSamples = 5;
const tempPrefix = 'stelaxis-p20-bench-';

function stagedFile(runtime, relative) {
  const file = fs.realpathSync(path.join(runtime, relative));
  const rel = path.relative(runtime, file);
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep) || !fs.statSync(file).isFile()) {
    throw new Error('Invalid staged file: ' + relative);
  }
  return file;
}

function measureWeb(runtime) {
  const index = stagedFile(runtime, 'apps/web/dist/index.html');
  const html = fs.readFileSync(index, 'utf8');
  const tags = Array.from(html.matchAll(/<script\s+[^>]*>/gi), ([tag]) => tag);
  const source = tags.find((tag) => /\btype=["']module["']/.test(tag))?.match(/\bsrc=["']([^"']+\.js)["']/)?.[1];
  if (!source || !/^\.?\/assets\/[\w.-]+\.js$/.test(source)) throw new Error('Staged web main module missing');
  const file = stagedFile(runtime, 'apps/web/dist/' + source.replace(/^\.?\//, ''));
  const raw = fs.readFileSync(file);
  const gzipBytes = gzipSync(raw, { level: 9 }).length;
  const webDist = path.dirname(index);
  const totalGzipByType = { html: 0, js: 0, css: 0 };
  for (const item of fs.readdirSync(webDist, { recursive: true, withFileTypes: true })) {
    if (!item.isFile()) continue;
    const type = path.extname(item.name).slice(1);
    if (!Object.hasOwn(totalGzipByType, type)) continue;
    const file = stagedFile(runtime, path.relative(runtime, path.join(item.parentPath, item.name)));
    totalGzipByType[type] += gzipSync(fs.readFileSync(file), { level: 9 }).length;
  }
  return {
    main: path.basename(file), rawBytes: raw.length, gzipBytes, gzipBytesLevel6: gzipSync(raw, { level: 6 }).length,
    totalGzipByType, totalGzipBytes: Object.values(totalGzipByType).reduce((sum, size) => sum + size, 0),
    limitBytes: 150 * 1024, passed: gzipBytes < 150 * 1024,
  };
}

function stats(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const percentile = (p) => {
    if (sorted.length === 0) return null;
    const index = (sorted.length - 1) * p;
    const lower = Math.floor(index);
    return sorted[lower] + (index - lower) * (sorted[Math.ceil(index)] - sorted[lower]);
  };
  return {
    count: sorted.length, min: sorted[0] ?? null, p50: percentile(0.5), p95: percentile(0.95),
    max: sorted.at(-1) ?? null, mean: sorted.length ? sorted.reduce((sum, value) => sum + value, 0) / sorted.length : null,
  };
}

function scopedCleanup(tempParent, dir) {
  const real = fs.realpathSync(dir);
  if (path.dirname(real) !== tempParent || !path.basename(real).startsWith(tempPrefix)) {
    throw new Error('Unexpected benchmark scratch directory');
  }
  fs.rmSync(real, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

async function main() {
  const args = parseArgs({ options: {
    runtime: { type: 'string' }, out: { type: 'string' }, node: { type: 'string' }, samples: { type: 'string' },
    probe: { type: 'boolean' }, help: { type: 'boolean' },
  } }).values;
  if (args.help) {
    console.log(usage);
    return;
  }
  const count = args.probe ? 1 : Number(args.samples ?? minimumSamples);
  if (!args.probe && (!Number.isSafeInteger(count) || count < minimumSamples || count > 50)) throw new Error(usage);
  const runtime = fs.realpathSync(args.runtime ?? path.join(project, 'apps/desktop/src-tauri/resources/runtime'));
  const packageBytes = fs.readFileSync(stagedFile(runtime, 'package.json'));
  const manifest = JSON.parse(packageBytes);
  const expected = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8')).version;
  if (manifest.name !== 'stelaxis-runtime' || !/^\d+\.\d+\.\d+$/.test(expected) || manifest.version !== expected) {
    throw new Error('Expected the staged ' + expected + ' runtime marker');
  }
  const stagedNode = stagedFile(runtime, process.platform === 'win32' ? 'node.exe' : 'node');
  const node = args.node ? fs.realpathSync(args.node) : stagedNode;
  const entry = stagedFile(runtime, 'apps/server/dist/index.js');
  const fingerprint = (buffer) => createHash('sha256').update(buffer).digest('hex');
  const options = { runtime, node, entry, version: manifest.version };
  const tempParent = fs.realpathSync(os.tmpdir());
  const report = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    mode: args.probe ? 'probe' : 'acceptance',
    version: manifest.version,
    packagedNode: node === stagedNode,
    process: { platform: process.platform, arch: process.arch, driverNodeVersion: process.version },
    entrySha256: fingerprint(fs.readFileSync(entry)),
    packageSha256: fingerprint(packageBytes),
    web: measureWeb(runtime),
    cold: [],
  };
  const output = args.out && path.resolve(args.out);
  if (output && (!fs.statSync(path.dirname(output)).isDirectory() || fs.existsSync(output))) {
    throw new Error('Benchmark output must be a new file in an existing directory');
  }
  const scratch = fs.mkdtempSync(path.join(tempParent, tempPrefix));
  try {
    for (let index = 0; index < count; index++) {
      const sample = await coldSample(options, path.join(scratch, 'cold-' + (index + 1)));
      report.cold.push(sample);
      console.log('[P20] Cold ' + (index + 1) + '/' + count + ' ' +
        (sample.error ?? sample.ready.coldMs.toFixed(2) + ' ms | EOF ' + sample.eof.ms.toFixed(2) + ' ms'));
    }
    report.stress = await stressSample(options, path.join(scratch, 'stress'));
    report.collision = await collisionSample(options, path.join(scratch, 'collision'));
    report.restart = await restartSample(options, path.join(scratch, 'restart'));
  } catch (error) {
    report.harnessError = error.message;
  } finally {
    try {
      scopedCleanup(tempParent, scratch);
    } catch (error) {
      report.scratchCleanupError = error.message;
    }
    report.scratchRemoved = !fs.existsSync(scratch);
  }
  report.stress ??= {};
  report.collision ??= { passed: false };
  report.restart ??= { passed: false };
  report.finishedAt = new Date().toISOString();
  report.statistics = {
    coldMs: stats(report.cold.map((sample) => sample.ready?.coldMs)),
    eofMs: stats([...report.cold.map((sample) => sample.eof?.ms), report.stress.eof?.ms]),
  };
  report.gates = {
    cold: report.cold.length === count && report.cold.every((sample) => sample.coldPass),
    eof: report.cold.length === count && report.cold.every((sample) => sample.eofPass) && report.stress.eofPass === true,
    burst: report.stress.burst?.passed ?? false,
    lifecycle: report.stress.lifecycle?.passed ?? false,
    collision: report.collision.passed,
    restartOwnership: report.restart.passed,
    web: report.web.passed,
    staged: report.packagedNode && report.scratchRemoved,
    offline: [...report.cold, report.stress, report.collision, report.restart].every((sample) => sample.offlineAttempts?.length === 0),
    cleanup: [...report.cold, report.stress, report.collision, report.restart].every((sample) => !sample.cleanupError),
    harness: !report.harnessError,
  };
  report.passed = report.mode === 'acceptance' && Object.values(report.gates).every(Boolean);
  if (output) fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ mode: report.mode, passed: report.passed, gates: report.gates,
    statistics: report.statistics, stressError: report.stress.error, collisionError: report.collision.error, restartError: report.restart.error }));
  if (report.harnessError) process.exitCode = 2;
  else if (!Object.values(report.gates).every(Boolean)) process.exitCode = 1;
}

main().catch((error) => {
  console.error('[P20] ' + error.message);
  process.exitCode = 2;
});
