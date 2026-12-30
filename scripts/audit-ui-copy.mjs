import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanUiSource } from './audit-ui-source.mjs';
import { auditRoutes } from './audit-route-program.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TEST_FILE = /\.(?:spec|test)\.[cm]?[jt]sx?$/i;
const SOURCE_EXT = /\.(?:[cm]?[jt]s|[jt]sx|css|py)$/i;
const BUILT_INS = [
  'dataset-studio', 'dataset-collector', 'dataset-tagger', 'training-engine', 'provider-colab',
  'storage-cloud', 'trainer-studio', 'workflow-automation', 'workload-comfyui',
];

const EXCLUDED_DIRS = new Set([
  'node_modules', 'dist', 'coverage', '__pycache__', 'tests', '__tests__', 'fixtures', '__fixtures__',
  'archives', 'archived', '__archive__',
]);

async function optionalStat(file) {
  try { return await lstat(file); }
  catch (error) { if (error?.code === 'ENOENT') return undefined; throw error; }
}

async function sourceFiles(root, target, directory = target, onlyPython = false) {
  const files = [];
  const entries = await readdir(path.join(root, directory), { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const file = path.posix.join(directory, entry.name);
    if (EXCLUDED_DIRS.has(entry.name) && entry.isDirectory()) continue;
    if (entry.isDirectory()) files.push(...await sourceFiles(root, target, file, onlyPython));
    else if (entry.isFile() && !TEST_FILE.test(entry.name) && (onlyPython ? /\.py$/i : SOURCE_EXT).test(entry.name)) files.push(file);
    else if (entry.isSymbolicLink()) throw new Error('出现在源码目录中的连接需处理 · ' + file);
  }
  if (directory === target && !onlyPython && files.length === 0) throw new Error('源码目录没有可巡检文件 · ' + target);
  return files;
}

export async function auditUi(root) {
  const pluginEntries = await readdir(path.join(root, 'plugins'), { withFileTypes: true });
  const link = pluginEntries.find(entry => entry.isSymbolicLink());
  if (link) throw new Error('插件源码目录含连接 · plugins/' + link.name);
  const pluginNames = pluginEntries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name).sort();
  for (const required of BUILT_INS) {
    if (!pluginNames.includes(required)) throw new Error('缺少内置插件源码目录 · plugins/' + required);
  }
  const targets = [
    'apps/web/src', 'apps/server/src', 'packages/ui/src', 'packages/core/src', 'packages/plugin-sdk/src',
    ...pluginNames.map(name => 'plugins/' + name + '/src'),
  ];
  const counts = { headings: 0, buttons: 0 };
  const filesByTarget = Object.create(null);
  const findings = [];
  const typeScript = new Map();
  const retiredPaths = [
    { path: 'plugins/trainer-studio/src/ui', rule: 'retired-source-directory', detail: '移除已退役的训练界面目录' },
    { path: 'plugins/trainer-studio/src/diagnosticFixRoute.ts', rule: 'retired-source-file', detail: '移除已退役的诊断修复路由源码文件' },
  ];
  for (const item of retiredPaths) {
    if (await optionalStat(path.join(root, item.path))) {
      findings.push({ file: item.path, line: 1, column: 1, rule: item.rule, detail: item.detail });
    }
  }

  async function scanTarget(target, onlyPython) {
    const info = await optionalStat(path.join(root, target));
    if (!info && onlyPython) return;
    if (!info?.isDirectory()) throw new Error('源码目标缺失或不是实际目录 · ' + target);
    const files = await sourceFiles(root, target, target, onlyPython);
    filesByTarget[target] = files.length;
    for (const file of files) {
      const text = await readFile(path.join(root, file), 'utf8');
      const result = scanUiSource(file, text);
      counts.headings += result.counts.headings;
      counts.buttons += result.counts.buttons;
      findings.push(...result.findings);
      if (/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file)) typeScript.set(file, text);
    }
  }
  for (const target of targets) await scanTarget(target, false);
  for (const name of pluginNames) {
    for (const dir of ['runtime', 'scripts']) await scanTarget('plugins/' + name + '/' + dir, true);
  }
  const emitted = new Set();
  auditRoutes(typeScript, (rule, module, node, detail) => {
    const position = node.getStart(module.source);
    const key = module.file + ':' + position + ':' + rule;
    if (emitted.has(key)) return;
    emitted.add(key);
    const at = module.source.getLineAndCharacterOfPosition(position);
    findings.push({ file: module.file, line: at.line + 1, column: at.character + 1, rule, detail });
  });
  const filesScanned = Object.values(filesByTarget).reduce((sum, count) => sum + count, 0);
  if (!filesScanned) throw new Error('巡检没有读取任何源码');
  const byRule = Object.create(null);
  for (const { rule } of findings) byRule[rule] = (byRule[rule] ?? 0) + 1;
  return { passed: findings.length === 0, filesScanned, filesByTarget, counts, byRule, findings };
}

function options(args) {
  const result = { root: ROOT, json: false, help: false };
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (item === '--json') result.json = true;
    else if (item === '--help') result.help = true;
    else if (item === '--root' && args[index + 1] && !args[index + 1].startsWith('--')) {
      result.root = path.resolve(args[++index]);
    } else throw new Error('无法识别的参数 · ' + item);
  }
  return result;
}

async function main() {
  const opts = options(process.argv.slice(2));
  if (opts.help) {
    console.log('node scripts/audit-ui-copy.mjs [--root <project>] [--json]');
    return;
  }
  if (!(await stat(opts.root)).isDirectory()) throw new Error('项目根路径不是目录');
  const report = await auditUi(opts.root);
  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log('界面巡检 · ' + report.filesScanned + ' 文件 · ' + report.findings.length + ' 项违规');
    for (const item of report.findings) {
      console.log('[' + item.rule + '] ' + item.file + ':' + item.line + ':' + item.column + ' · ' + item.detail);
    }
  }
  process.exitCode = report.passed ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('巡检未完成 · ' + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 2;
  });
}
