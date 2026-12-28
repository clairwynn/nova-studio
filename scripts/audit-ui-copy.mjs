import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanUiSource } from './audit-ui-source.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SOURCE_EXT = /\.(?:[cm]?[jt]s|[jt]sx|css)$/i;
const BUILT_INS = [
  'dataset-studio', 'dataset-collector', 'dataset-tagger', 'training-engine', 'provider-colab',
  'storage-cloud', 'trainer-studio', 'workflow-automation', 'workload-comfyui',
];

async function sourceFiles(root, target, directory = target) {
  const files = [];
  const entries = await readdir(path.join(root, directory), { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const file = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(root, target, file));
    else if (entry.isFile() && SOURCE_EXT.test(entry.name)) files.push(file);
    else if (entry.isSymbolicLink()) throw new Error('出现在源码目录中的连接需处理 · ' + file);
  }
  if (directory === target && files.length === 0) throw new Error('源码目录没有可巡检文件 · ' + target);
  return files;
}

export async function auditUi(root) {
  const pluginEntries = await readdir(path.join(root, 'plugins'), { withFileTypes: true });
  const pluginNames = pluginEntries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  for (const required of BUILT_INS) {
    if (!pluginNames.includes(required)) throw new Error('缺少内置插件源码目录 · plugins/' + required);
  }
  const targets = ['apps/web/src', 'packages/ui/src', ...pluginNames.sort().map((name) => 'plugins/' + name + '/src')];
  const counts = { headings: 0, buttons: 0 };
  const filesByTarget = Object.create(null);
  const findings = [];

  for (const target of targets) {
    const files = await sourceFiles(root, target);
    filesByTarget[target] = files.length;
    for (const file of files) {
      const source = await readFile(path.join(root, file), 'utf8');
      const result = scanUiSource(file, source);
      counts.headings += result.counts.headings;
      counts.buttons += result.counts.buttons;
      findings.push(...result.findings);
    }
  }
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
