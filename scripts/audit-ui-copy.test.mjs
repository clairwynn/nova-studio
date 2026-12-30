import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./audit-ui-copy.mjs', import.meta.url));
const targets = [
  'apps/web/src', 'apps/server/src', 'packages/ui/src', 'packages/core/src', 'packages/plugin-sdk/src', 'plugins/dataset-studio/src',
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
    'export const Page = () => <section><h1>123456789012</h1><p>训练 · 健康</p><button>{label}</button></section>;',
    'const labelExample = "any";',
    'const maintenance = () => {}, time = 3000;',
    'setInterval(maintenance, time);',
  ].join('\n'), 'utf8');
  const clean = run(root);
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(JSON.parse(clean.stdout).filesScanned, 15);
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

test('blocks active copy, inline toasts, async route I/O, unvalidated bodies, modal blur, bare bash and retired routes', async (context) => {
  const root = await fixture(context);
  await writeFile(path.join(root, 'apps/web/src/Toast.tsx'), [
    'const hint = "recom" + "mended";',
    'export function ToastProvider({ children }) {',
    '  return <section className="flex flex-col">{children}<ToastShelf /></section>;',
    '}',
    'export const Tags = () => <Badge aria-label={hint}>建议保留</Badge>;',
    'export const Layout = () => <ToastProvider><AppShell /><NotificationRail /></ToastProvider>;',
    'const options = [{ label: "智能检索" }];',
    'const hintText = "零拷贝联接";',
    'export const Overlay = () => <div className={cn("fixed inset-0", "backdrop-blur-sm")} />;',
    'export const failure = () => { throw new Error("你可以继续试试"); };',
  ].join('\n'), 'utf8');
  await writeFile(path.join(root, 'apps/web/src/modal.css'),
    '.stelaxis-overlay { position:fixed; inset:0; -webkit-backdrop-filter:blur(2px); }', 'utf8');

  const plugin = path.join(root, 'plugins/provider-colab/src');
  await writeFile(path.join(plugin, 'archiveHelper.ts'), [
    'import { copyFileSync as heavyweight } from "node:fs";',
    'export function inspect() { return heavyweight("fixture", "copy"); }',
  ].join('\n'), 'utf8');
  await writeFile(path.join(plugin, 'routes.ts'), [
    'import { z as validator } from "zod";',
    'import { inspect as loadArtifact } from "./archiveHelper.js";',
    'import ZipAlias from "adm-zip";',
    'const schema = validator.object({ title: validator.string() });',
    'const pretend = { parse: (saved) => saved };',
    'ctx.registerRoute({ method: "POST", path: "/write", async handler(req) {',
    '  const original = req.body;',
    '  const decoded = schema.safeParse(original);',
    '  if (!decoded.success) return { status: 400 };',
    '  const value = original as { title: string };',
    '  loadArtifact(); new ZipAlias(value.title);',
    '  return { body: value };',
    '} });',
    'ctx.registerRoute({ method: "PATCH", path: "/fake-schema", handler({ body: args }) {',
    '  return pretend.parse(args);',
    '} });',
    'const route = (method, path, callback) => ctx.registerRoute({ method, path, handler: req => callback(req) });',
    'route("GET", "/wrapped-list", () => { loadArtifact(); new ZipAlias("fixture"); });',
    'route("POST", "/wrapped-write", request => {',
    '  const result = schema.safeParse(request.body);',
    '  const accepted = result.success;',
    '  return { body: result.data };',
    '});',
    'ctx.registerRoute({ method: "POST", path: "/runs/:id/diagnostic-fix", handler: () => ({ status: 410 }) });',
    'const code = String.raw' + String.fromCharCode(96),
    'import subprocess',
    'subprocess.Popen(["bash", "-lc", "printf fixture"])',
    String.fromCharCode(96) + ';',
  ].join('\n'), 'utf8');
  await mkdir(path.join(root, 'plugins/provider-colab/scripts'));
  await writeFile(path.join(root, 'plugins/provider-colab/scripts/helper.py'), [
    'from subprocess import run as launch',
    "command = ['bash', '-c', 'printf fixture']",
    'launch(command)',
  ].join('\n'), 'utf8');
  await mkdir(path.join(root, 'plugins/trainer-studio/src/ui'));

  const result = run(root);
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  for (const rule of ['banned-ui-copy', 'toast-outside-portal', 'sync-route-io',
    'request-body-cast', 'write-body-zod', 'modal-backdrop-blur', 'python-bare-bash',
    'retired-source-directory', 'retired-route']) {
    assert.ok(report.byRule[rule] > 0, rule);
  }
  assert.equal(report.byRule['write-body-zod'], 3);
  const locations = report.findings.filter(finding => finding.rule === 'sync-route-io');
  assert.ok(locations.some(finding => finding.file.endsWith('archiveHelper.ts') && finding.line === 2));
  assert.equal(locations.filter(finding => finding.detail.startsWith('new AdmZip')).length, 2);
  assert.equal(report.byRule['toast-outside-portal'], 2);
  assert.equal(report.byRule['python-bare-bash'], 2);
  for (const term of ['recommended', '零拷贝联接', '建议', '智能']) {
    assert.ok(report.findings.some(finding => finding.rule === 'banned-ui-copy' && finding.detail === term), term);
  }
});

test('accepts real portals, complete validation, startup-only I/O and explicit interpreter resolution', async (context) => {
  const root = await fixture(context);
  await writeFile(path.join(root, 'apps/web/src/Toast.tsx'), [
    'import { createPortal as mount } from "react-dom";',
    'const OLD_NAMES = { "星枢": "Stelaxis" };',
    'export function ToastProvider({ children }) {',
    '  return <Ctx.Provider value={value}>',
    '    <div className="h-dvh">{children}</div>',
    '    {items.length > 0 && mount(<ToastShelf />, document.body)}',
    '  </Ctx.Provider>;',
    '}',
    'export const Card = () => <div className="fixed top-0 backdrop-blur-sm">B/A 矩阵 · TF32 矩阵</div>;',
    'export const fieldKey = "suggested";',
    'export const Layout = () => <ToastProvider><AppShell />{mount(<NotificationRail />, document.body)}</ToastProvider>;',
  ].join('\n'), 'utf8');

  await writeFile(path.join(root, 'apps/web/src/card.css'),
    '.fixed-card { position:fixed; inset:0 12px; backdrop-filter:blur(2px); }', 'utf8');

  const plugin = path.join(root, 'plugins/provider-colab/src');
  await writeFile(path.join(plugin, 'schema.ts'), [
    'import { z } from "zod";',
    'export const writeSchema = z.object({ name: z.string() }).strict();',
    'export const validateWrite = value => writeSchema.parse(value);',
  ].join('\n'), 'utf8');
  await writeFile(path.join(plugin, 'routes.ts'), [
    'import fs from "node:fs";',
    'import { writeSchema as validation, validateWrite } from "./schema.js";',
    'const frozenStartup = fs.readFileSync("fixture");',
    'ctx.registerRoute({ method: "POST", path: "/write", handler({ body: raw }) {',
    '  const result = validation.safeParse(raw ?? {});',
    '  if (!result.success) return { status: 400 };',
    '  return { body: result.data };',
    '} });',
    'ctx.registerRoute({ method: "DELETE", path: "/clear", handler: () => ({ body: frozenStartup }) });',
    'const route = (method, path, callback) => ctx.registerRoute({ method, path, handler: req => callback(req) });',
    'route("POST", "/wrapped-write", req => ({ body: validateWrite(req.body) }));',
    'const code = String.raw' + String.fromCharCode(96),
    'import subprocess, shutil',
    'subprocess.run([shutil.which("bash") or "bash", "-lc", "printf fixture"], shell=False)',
    String.fromCharCode(96) + ';',
  ].join('\n'), 'utf8');
  const archived = path.join(root, 'apps/web/src/__archive__');
  await mkdir(archived);
  await writeFile(path.join(archived, 'old.tsx'), 'export const Tag = () => <Badge>旧版炼丹</Badge>;', 'utf8');

  const result = run(root);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(result.stdout).findings, []);
});

test('Rule 1 catches single-word recommended/suggested in expanded copyField props and fields', async (context) => {
  const root = await fixture(context);
  await writeFile(path.join(root, 'apps/web/src/CopyFields.tsx'), [
    'const reason = "suggested";',
    'export const Panel = () => (',
    '  <Card helperText="recommended" confirmLabel="suggested" emptyTitle="recommended" badge="suggested" />',
    ');',
    'export const meta = {',
    '  warning: "recommended",',
    '  summary: "suggested",',
    '  body: "recommended",',
    '  reason,',
    '};',
  ].join('\n'), 'utf8');
  const dirty = run(root);
  assert.equal(dirty.status, 1, dirty.stderr);
  const report = JSON.parse(dirty.stdout);
  assert.equal(report.byRule['banned-ui-copy'], 8);
  assert.equal(report.findings.filter(f => f.detail === 'recommended').length, 4);
  assert.equal(report.findings.filter(f => f.detail === 'suggested').length, 4);
});

test('Rule 4 audits apps/server/src JSON write routes without false positives on stream uploads or plugin dispatch', async (context) => {
  const root = await fixture(context);
  await writeFile(path.join(root, 'apps/server/src/cleanRoutes.ts'), [
    'import { Readable } from "node:stream";',
    'import { z } from "zod";',
    'const ActionSchema = z.object({ force: z.boolean().optional() }).strict();',
    'function targetsHistory(payload: unknown): boolean { return Boolean(payload && typeof payload === "object"); }',
    'function writesLegacyRun(req: { method: string; body: unknown }): boolean {',
    '  return req.method !== "GET" && targetsHistory(req.body);',
    '}',
    'export function registerClean(app: any, plugins: any, saveUpload: any) {',
    '  app.post("/api/core/action", async (req: any, reply: any) => {',
    '    const parsed = ActionSchema.safeParse(req.body === undefined ? {} : req.body);',
    '    if (!parsed.success) return reply.code(400).send({});',
    '    return { ok: true, force: parsed.data.force };',
    '  });',
    '  app.post("/api/core/plugins/install-zip", async (req: any, reply: any) => {',
    '    if (!(req.body instanceof Readable)) return reply.code(400).send({});',
    '    await saveUpload(req.body);',
    '    return { ok: true };',
    '  });',
    '  app.post("/api/core/upload-buffer", async (req: any, reply: any) => {',
    '    if (!Buffer.isBuffer(req.body)) return reply.code(400).send({});',
    '    await saveUpload(req.body);',
    '  });',
    '  app.post("/api/core/upload-multipart", async (req: any) => {',
    '    const file = await req.file();',
    '    return { ok: Boolean(file) };',
    '  });',
    '  app.all("/api/plugins/:pluginId/*", async (req: any, reply: any) => {',
    '    const matched = plugins.matchRoute("p", req.method, "/x");',
    '    if (writesLegacyRun(req)) return reply.code(409).send({});',
    '    return matched.route.handler({ body: req.body, rawRequest: req });',
    '  });',
    '}',
  ].join('\n').replace(/: any/g, ': unknown'), 'utf8');
  const clean = run(root);
  assert.equal(clean.status, 0, clean.stderr || clean.stdout);

  await writeFile(path.join(root, 'apps/server/src/badRoutes.ts'), [
    'import { Readable } from "node:stream";',
    'export function registerBad(app: Record<string, Function>, save: Function) {',
    '  const readProvider = (req: { body: unknown }) => {',
    '    const b = req.body as { providerId?: string } | undefined;',
    '    return b?.providerId;',
    '  };',
    '  app.post("/api/core/plugins/install-folder", async (req: { body: unknown }) => {',
    '    const body = (req.body ?? {}) as { folderPath?: unknown };',
    '    return save(body.folderPath);',
    '  });',
    '  app.put("/api/core/settings/:scope", async (req: { body: unknown }) => {',
    '    if (typeof req.body !== "object" || !req.body) return;',
    '    return save(req.body);',
    '  });',
    '  const map = [{ route: "/api/control/stop" }];',
    '  for (const item of map) {',
    '    app.post(item.route, async (req: { body: unknown }) => {',
    '      readProvider(req);',
    '      const body = (req.body ?? {}) as Record<string, unknown>;',
    '      return save(body.sessionName);',
    '    });',
    '  }',
    '  app.post("/api/core/fake-stream", async (req: { body: unknown }) => {',
    '    if (!(req.body instanceof Readable)) { void 0; }',
    '    return save(req.body);',
    '  });',
    '  app.post("/api/core/cast-stream", async (req: { body: unknown }) => {',
    '    if (!(req.body instanceof Readable)) return;',
    '    const stream = req.body as Readable;',
    '    return save(stream);',
    '  });',
    '}',
  ].join('\n'), 'utf8');
  const dirty = run(root);
  assert.equal(dirty.status, 1, dirty.stderr);
  const report = JSON.parse(dirty.stdout);
  assert.equal(report.byRule['request-body-cast'], 4);
  assert.equal(report.byRule['write-body-zod'], 6);
});

test('Rule 6 catches embedded Python built via .join, + concat, and multiline from subprocess import', async (context) => {
  const root = await fixture(context);
  await writeFile(path.join(root, 'plugins/provider-colab/src/embedded.ts'), [
    'const safe = [',
    '  "import shutil, subprocess",',
    '  \'subprocess.run([shutil.which("bash") or "bash", "-c", "ok"])\',',
    '].join("\\n");',
    'const joined = [',
    '  "import subprocess",',
    '  \'subprocess.run(["bash", "-lc", "echo joined"])\',',
    '].join("\\n");',
    'const multilineLines = [',
    '  "from subprocess import (",',
    '  "  run as launch,",',
    '  ")",',
    '  \'launch(["bash", "-c", "echo multi"])\',',
    '];',
    'const multi = multilineLines.join("\\n");',
    'const plus = "import subprocess\\n" + \'subprocess.Popen(["bash", "-c", "echo plus"])\';',
    'const split = "import subprocess\\nsubprocess.run([\\"" + "ba" + "sh" + "\\", \\"-c\\", \\"echo split\\"])";',
    'export const scripts = { safe, joined, multi, plus, split };',
  ].join('\n'), 'utf8');
  await mkdir(path.join(root, 'plugins/provider-colab/scripts'), { recursive: true });
  await writeFile(path.join(root, 'plugins/provider-colab/scripts/multiline.py'), [
    'from subprocess import (',
    '    Popen,',
    '    run as exec_cmd,',
    ')',
    'exec_cmd(["bash", "-c", "echo py"])',
  ].join('\n'), 'utf8');
  const dirty = run(root);
  assert.equal(dirty.status, 1, dirty.stderr);
  const report = JSON.parse(dirty.stdout);
  assert.equal(report.byRule['python-bare-bash'], 5);
  const pyHits = report.findings.filter(f => f.rule === 'python-bare-bash');
  assert.ok(pyHits.some(f => f.file.endsWith('embedded.ts') && f.line === 7));
  assert.ok(pyHits.some(f => f.file.endsWith('embedded.ts') && f.line === 13));
  assert.ok(pyHits.some(f => f.file.endsWith('embedded.ts') && f.line === 16));
  assert.ok(pyHits.some(f => f.file.endsWith('embedded.ts') && f.line === 17));
  assert.ok(pyHits.some(f => f.file.endsWith('multiline.py') && f.line === 5));
});

test('Rule 7 explicitly rejects retired plugins/trainer-studio/src/diagnosticFixRoute.ts even without route strings', async (context) => {
  const root = await fixture(context);
  await writeFile(path.join(root, 'plugins/trainer-studio/src/diagnosticFixRoute.ts'),
    'export const retiredPlaceholder = true;\n', 'utf8');
  const dirty = run(root);
  assert.equal(dirty.status, 1, dirty.stderr);
  const report = JSON.parse(dirty.stdout);
  assert.equal(report.byRule['retired-source-file'], 1);
  assert.equal(report.findings[0].file, 'plugins/trainer-studio/src/diagnosticFixRoute.ts');
});
