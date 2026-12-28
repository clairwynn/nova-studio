#!/usr/bin/env node
// Local Windows candidate only. No upload, signing or installation.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const home = fileURLToPath(new URL('../', import.meta.url));
const desktop = path.join(home, 'apps/desktop');
const shell = path.join(desktop, 'src-tauri');
const target = path.resolve(process.env.CARGO_TARGET_DIR || path.join(shell, 'target'));
const load = name => JSON.parse(readFileSync(name, 'utf8'));
const config = load(path.join(shell, 'tauri.conf.json'));
const runner = process.env.npm_execpath;
const defaultStage = path.join(shell, 'resources/runtime');

function node(args, cwd = home, accept = [0]) {
  const child = spawnSync(process.execPath, args, { cwd, windowsHide: true, stdio: 'inherit' });
  if (child.error) throw child.error;
  if (!accept.includes(child.status)) throw new Error('命令失败 ' + path.basename(args[0]) + ' · ' + child.status);
  return child.status;
}

const run = task => node([runner, 'run', task]);
async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function fingerprint(folder) {
  const entries = readdirSync(folder, { recursive: true, withFileTypes: true });
  const names = entries.filter(d => d.isFile()).map(d => path.relative(folder, path.join(d.parentPath, d.name))).sort();
  const files = {};
  for (const name of names) files[name.split(path.sep).join('/')] = await digest(path.join(folder,name));
  return files;
}

async function build() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('需要 Windows x64 构建环境');
  if (!runner || !existsSync(runner)) throw new Error('请从仓库根目录运行 pnpm release');
  if (config.version !== load(path.join(home, 'package.json')).version) throw new Error('桌面与源码版本不一致');
  const loader = path.join(shell,'resources/loader/WebView2Loader.dll');
  if (!existsSync(loader)) throw new Error('缺少 x64 WebView2Loader.dll');
  if (!process.env.STELAXIS_NODE_RUNTIME_DIR) throw new Error('请设置 STELAXIS_NODE_RUNTIME_DIR');
  const out = path.resolve(process.env.STELAXIS_CANDIDATE_DIR || path.join(target, 'candidates'));
  mkdirSync(out,{recursive:true});
  const evidence = mkdtempSync(path.join(out,'stelaxis-' + config.version + '-'));
  console.log('本机验收目录',evidence);
  process.env.CARGO_NET_OFFLINE = 'true';
  process.env.pnpm_config_offline = 'true';
  run('build:icons');
  run('build:packages');
  run('verify');
  run('audit:copy');

  // Measure an isolated payload before replacing the desktop runtime.
  const measured = path.join(evidence,'runtime');
  const report = path.join(evidence,'performance.json');
  node(['scripts/stage-desktop-resources.mjs','--output',measured]);
  const stageHashes = await fingerprint(measured);
  const bench = node(['scripts/bench-runtime.mjs','--runtime',measured,'--out',report],home,[0,1]);
  const result = load(report);
  const failed = Object.entries(result.gates).filter(([,pass]) => pass !== true).map(([name]) => name);
  const deferCold = process.env.STELAXIS_CANDIDATE_DEFER_COLD === '1' &&
    failed.length === 1 && failed[0] === 'cold';
  if (result.mode !== 'acceptance' || result.version !== config.version ||
      result.entrySha256 !== stageHashes['apps/server/dist/index.js'] ||
      result.packageSha256 !== stageHashes['package.json'] || ((bench || !result.passed) && !deferCold)) {
    throw new Error('性能或运行时检查未通过 ' + failed.join(', '));
  }
  if (deferCold) console.warn('冷启动未满足原门槛，保留完整报告，仅生成未签名候选。');
  run('stage:desktop');
  const shipped = await fingerprint(defaultStage);
  if (JSON.stringify(shipped) !== JSON.stringify(stageHashes)) throw new Error('封包资源与实测文件不一致');
  const startedAt = Date.now();
  node(['./node_modules/@tauri-apps/cli/tauri.js','build','--ci','--no-sign','--bundles','nsis',
    '--','--locked','--offline'],desktop);
  const file = config.productName + '_' + config.version + '_x64-setup.exe';
  const installer = path.join(target,'release/bundle/nsis',file);
  const stat = statSync(installer);
  if (!stat.isFile() || !stat.size || stat.mtimeMs + 2000 < startedAt) throw new Error('没有取得本次新生成的安装包');
  const sha256 = await digest(installer);
  writeFileSync(path.join(evidence,'SHA256SUMS.txt'), sha256 + '  ' + file + '\n',{flag:'wx'});
  writeFileSync(path.join(evidence,'candidate.json'),JSON.stringify({
    file,bytes:stat.size,sha256,version:config.version,resourceCount:Object.keys(shipped).length,resources:shipped,
    signed:false,passedPerformance:result.passed,deferredColdStart:deferCold,
  },null,2)+'\n',{flag:'wx'});
  console.log('未签名候选', installer, sha256);
}

build().catch(error => {
  console.error(error instanceof Error ? error.message : '候选构建未完成');
  process.exitCode = 1;
});
