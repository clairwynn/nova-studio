#!/usr/bin/env node
/**
 * Stages a self-contained Node 24 runtime into `apps/desktop/src-tauri/resources/runtime/`
 * so the packaged NSIS desktop installer runs cleanly outside the repository workspace.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const stageRoot = path.join(rootDir, 'apps', 'desktop', 'src-tauri', 'resources', 'runtime');

function copyDir(src, dst, filterFn = () => true) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (!filterFn(s, ent)) continue;
    if (ent.isDirectory()) {
      copyDir(s, d, filterFn);
    } else if (ent.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

async function main() {
  fs.rmSync(stageRoot, { recursive: true, force: true });
  fs.mkdirSync(path.join(stageRoot, 'apps', 'server', 'dist'), { recursive: true });

  // 1. Package marker so Node treats .js as ESM
  fs.writeFileSync(
    path.join(stageRoot, 'package.json'),
    JSON.stringify({ name: 'nova-studio-runtime', private: true, type: 'module' }, null, 2),
    'utf8',
  );

  // 2. Self-contained single-file server bundle (zero node_modules required at runtime)
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'apps', 'server', 'src', 'index.ts')],
    outfile: path.join(stageRoot, 'apps', 'server', 'dist', 'index.js'),
    bundle: true,
    minify: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    external: ['node:*'],
    banner: {
      js: `import { createRequire as __novaCreateRequire } from 'node:module'; const require = __novaCreateRequire(import.meta.url);`,
    },
  });

  // 3. Copy built web frontend assets (fail fast if web hasn't been built)
  const webDistSrc = path.join(rootDir, 'apps', 'web', 'dist');
  if (!fs.existsSync(path.join(webDistSrc, 'index.html'))) {
    throw new Error('缺少 apps/web/dist/index.html，请先运行 pnpm build');
  }
  copyDir(webDistSrc, path.join(stageRoot, 'apps', 'web', 'dist'));

  // 4. Copy CLI / MCP bridge scripts
  const scriptsDst = path.join(stageRoot, 'scripts');
  fs.mkdirSync(scriptsDst, { recursive: true });
  for (const name of ['nova-ctl.mjs', 'nova-mcp.mjs']) {
    const s = path.join(rootDir, 'scripts', name);
    if (fs.existsSync(s)) fs.copyFileSync(s, path.join(scriptsDst, name));
  }

  // 5. Copy built official plugins (manifest + dist/*.mjs + scripts/*) — safely handles 0-plugin / missing plugins/
  const pluginsSrc = path.join(rootDir, 'plugins');
  const pluginsDst = path.join(stageRoot, 'plugins');
  fs.mkdirSync(pluginsDst, { recursive: true });
  if (fs.existsSync(pluginsSrc)) {
    for (const ent of fs.readdirSync(pluginsSrc, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const pSrc = path.join(pluginsSrc, ent.name);
      const manifestPath = path.join(pSrc, 'nova.plugin.json');
      if (!fs.existsSync(manifestPath)) continue;
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest.entry?.server && !fs.existsSync(path.join(pSrc, manifest.entry.server))) {
        throw new Error(`插件 ${manifest.id} 缺少后端产物 ${manifest.entry.server}，请先运行 pnpm build:plugins`);
      }
      if (manifest.entry?.client && !fs.existsSync(path.join(pSrc, manifest.entry.client))) {
        throw new Error(`插件 ${manifest.id} 缺少前端产物 ${manifest.entry.client}，请先运行 pnpm build:plugins`);
      }
      const pDst = path.join(pluginsDst, ent.name);
      fs.mkdirSync(pDst, { recursive: true });
      fs.copyFileSync(manifestPath, path.join(pDst, 'nova.plugin.json'));
      copyDir(path.join(pSrc, 'dist'), path.join(pDst, 'dist'), (_p, e) => !e.name.endsWith('.map'));
      copyDir(path.join(pSrc, 'scripts'), path.join(pDst, 'scripts'));
    }
  } else {
    console.log('[stage-desktop] no plugins/ directory found; staged empty plugins directory');
  }

  console.log(`[stage-desktop] staged standalone runtime into ${stageRoot}`);
}

main().catch((err) => {
  console.error('[stage-desktop] failed:', err);
  process.exit(1);
});
