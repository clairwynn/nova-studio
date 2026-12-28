import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./audit-ui-copy.mjs', import.meta.url));
const targets = [
  'apps/web/src', 'packages/ui/src', 'plugins/dataset-studio/src',
  'plugins/dataset-collector/src', 'plugins/dataset-tagger/src', 'plugins/training-engine/src', 'plugins/provider-colab/src',
  'plugins/storage-cloud/src', 'plugins/trainer-studio/src', 'plugins/workflow-automation/src', 'plugins/workload-comfyui/src',
];

function run(root) {
  return spawnSync(process.execPath, [script, '--root', root, '--json'], { encoding: 'utf8' });
}

async function fixture(context) {
  const parent = tmpdir();
  const base = await mkdtemp(path.join(parent, 'stelaxis-ui-audit-'));
  context.after(() => rm(base, { recursive: true, force: true }));
  for (const target of targets) {
    const folder = path.join(base, target);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'clean.ts'), 'export const available = true;\n', 'utf8');
  }
  return base;
}

test('the scanner evaluates conditionals, referenced timers, CSS and mixed type aliases', async (context) => {
  const root = await fixture(context);
  const page = path.join(root, 'apps/web/src/Page.tsx');
  await writeFile(page, [
    'const label = "1234567890";',
    'export const Page = () => <section><h1>123456789012</h1><p>炼丹 · 健康</p><button>{label}</button></section>;',
    'const labelExample = "any";',
    'const maintenance = () => {}, time = 3000;',
    'setInterval(maintenance, time);',
  ].join('\n'), 'utf8');
  const clean = run(root);
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(JSON.parse(clean.stdout).filesScanned, 12);
  assert.equal(JSON.parse(clean.stdout).findings.length, 0);

  await writeFile(page, [
    'const alternate = "1234567890123";',
    'const longAction = "12345678901";',
    'type Payload = ({ value: any } | { value: number })[];',
    'const endpoint = "/api/core/health";',
    'function load() { void window.fetch(endpoint); }',
    'const repeat = window["setInterval"];',
    'repeat(load, 1000);',
    'export const Page = ({ ready }: { ready: boolean }) => (',
    '  <section style={{ background: ready ? "var(--stelaxis-bg)" : "#f0f" }}>',
    '    <h1>{ready ? "主页" : alternate}</h1>',
    '    {ready ? <p>准备</p> : <p>原生驱动 · 账号池 · 代理桥接</p>}',
    '    <button className={cn("rounded", ready && "bg-[#abcdef]")}>{ready ? "保存" : longAction}</button>',
    '  </section>',
    ');',
  ].join('\n'), 'utf8');
  await writeFile(path.join(root, 'packages/ui/src/theme.css'), ':root { --stelaxis-test: #ffffff; }\n.card { background: #123456; }\n', 'utf8');
  const dirty = run(root);
  assert.equal(dirty.status, 1, dirty.stderr);
  const result = JSON.parse(dirty.stdout);
  assert.equal(result.passed, false);
  assert.deepEqual(result.byRule, {
    'hardcoded-hex-color': 3,
    'h1-length': 1,
    'redundant-subtitle': 1,
    'button-label-length': 1,
    'typescript-any': 1,
    'set-interval-api-poll': 1,
  });
  for (const issue of result.findings) {
    assert(Number.isInteger(issue.line) && issue.line > 0);
    assert(Number.isInteger(issue.column) && issue.column > 0);
  }
});

test('a missing module or empty source directory fails instead of reporting clean', async (context) => {
  const root = await fixture(context);
  const plugin = path.join(root, 'plugins/workflow-automation/src');
  await rm(path.join(plugin, 'clean.ts'));
  const empty = run(root);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /没有可巡检文件/);
  await rm(plugin, { recursive: true });
  const missing = run(root);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /workflow-automation/);
});
