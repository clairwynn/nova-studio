#!/usr/bin/env node
/**
 * Builds every plugin under `plugins/*` into runtime-loadable ESM bundles:
 *   - `dist/server.mjs` (loaded dynamically by PluginManager via Node `import()`)
 *   - `dist/client.mjs` (loaded dynamically by Web PluginHost, sharing host React / @stelaxis/ui / lucide-react)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pluginsRoot = path.join(rootDir, 'plugins');

const HOST_EXTERNALS = {
  react: 'React',
  'react/jsx-runtime': 'jsxRuntime',
  'react/jsx-dev-runtime': 'jsxRuntime',
  'react-dom': 'ReactDOM',
  '@stelaxis/ui': 'ui',
  'lucide-react': 'icons',
};

export const hostExternalsPlugin = {
  name: 'stelaxis-host-externals',
  setup(build) {
    const filter = new RegExp(
      `^(${Object.keys(HOST_EXTERNALS)
        .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('|')})$`,
    );
    build.onResolve({ filter }, (args) => ({
      path: args.path,
      namespace: 'stelaxis-host',
    }));
    build.onLoad({ filter: /.*/, namespace: 'stelaxis-host' }, (args) => {
      const prop = HOST_EXTERNALS[args.path];
      if (!prop) return null;
      if (args.path === 'react') {
        return {
          contents: `const mod = globalThis.__STELAXIS_HOST__.${prop}; export default mod; export const { useState, useEffect, useMemo, useCallback, useRef, useContext, createContext, Fragment, memo, forwardRef, useReducer, useLayoutEffect, useId, Suspense, createElement, Component, cloneElement, useTransition, useSyncExternalStore } = mod;`,
          loader: 'js',
        };
      }
      if (args.path === 'react-dom') {
        return {
          contents: `const mod = globalThis.__STELAXIS_HOST__.${prop}; export default mod; export const { createPortal, flushSync } = mod;`,
          loader: 'js',
        };
      }
      if (args.path === 'react/jsx-runtime' || args.path === 'react/jsx-dev-runtime') {
        return {
          contents: `const mod = globalThis.__STELAXIS_HOST__.${prop}; export const jsx = mod.jsx; export const jsxs = mod.jsxs; export const Fragment = mod.Fragment; export const jsxDEV = mod.jsxDEV || mod.jsx; export default mod;`,
          loader: 'js',
        };
      }
      if (args.path === '@stelaxis/ui') {
        return {
          contents: `const mod = globalThis.__STELAXIS_HOST__.${prop}; export default mod; export const { Button, Card, CardHeader, CardTitle, CardContent, Badge, StatusDot, Input, PathPickerInput, Textarea, Select, Switch, SegmentedControl, Tabs, InspectorDrawer, Modal, EmptyState, Skeleton, ErrorState, useDraftGuard, useOverlayLayer, hasActiveOverlay, hasLockedOverlay, isTopOverlay, renderOverlayPortal, TerminalLog, MetricCard, SchemaForm, ProgressBar, cn, MetricSparkline, VramBudgetBar, StepWizard, InfoTooltip } = mod;`,
          loader: 'js',
        };
      }
      if (args.path === 'lucide-react') {
        return {
          contents: `const mod = globalThis.__STELAXIS_HOST__.${prop}; export default mod; export const { Cpu, Cloud, Play, Square, RefreshCw, Plus, Trash2, FolderOpen, FolderPlus, Upload, UploadCloud, Download, Check, X, AlertTriangle, Settings, Terminal, ExternalLink, Sparkles, Database, Layers, Sliders, Puzzle, Search, ChevronLeft, ChevronRight, ChevronDown, Clock, HardDrive, Shield, ShieldCheck, Zap, Copy, RotateCcw, RotateCw, Eye, FileCode, Image, Images, Pause, ArrowRight, ArrowLeft, Info, Key, Link2, CheckCircle2, XCircle, Loader2, Activity, Globe, Wrench, Monitor, Flame, SlidersHorizontal, LayoutGrid, Save, Sun, Moon, Server, Package, ArrowDown, ArrowUp, Pencil, ClipboardPaste } = mod;`,
          loader: 'js',
        };
      }
      return {
        contents: `const mod = globalThis.__STELAXIS_HOST__.${prop}; export default mod;`,
        loader: 'js',
      };
    });
  },
};

export async function buildPluginEntry({ role, source, output, manifest }, { projectRoot, sourcemap = true, minifyServerWhitespace = false, serverPlugins = [] } = {}) {
  const server = role === 'server';
  const label = server ? 'Server' : 'Client';
  const identity = `// Stelaxis Plugin ${label} Bundle: ${manifest.id}@${manifest.version}`;
  const serverRequire = "import { createRequire as __stelaxisCreateRequire } from 'node:module'; const require = __stelaxisCreateRequire(import.meta.url);";
  return esbuild.build({
    ...(projectRoot && { absWorkingDir: projectRoot, metafile: true }),
    entryPoints: [source],
    outfile: output,
    bundle: true,
    format: 'esm',
    sourcemap,
    minifyWhitespace: server && minifyServerWhitespace,
    ...(server
      ? { platform: 'node', target: 'node24', external: ['node:*'], plugins: serverPlugins }
      : { platform: 'browser', target: 'es2022', jsx: 'automatic', plugins: [hostExternalsPlugin] }),
    banner: { js: server ? identity + '\n' + serverRequire : identity },
  });
}

async function buildPlugin(pluginDir, productDir, { clientsOnly, serversOnly }) {
  const manifestPath = path.join(pluginDir, 'stelaxis.plugin.json');
  if (!fs.existsSync(manifestPath)) return;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const distDir = path.join(productDir, 'dist');
  fs.mkdirSync(distDir, { recursive: true });

  const serverSrc = path.join(pluginDir, 'src', 'server.ts');
  if (!clientsOnly && fs.existsSync(serverSrc)) {
    await buildPluginEntry({ role: 'server', source: serverSrc, output: path.join(distDir, 'server.mjs'), manifest });
  }

  const clientSrcTsx = path.join(pluginDir, 'src', 'client.tsx');
  const clientSrcTs = path.join(pluginDir, 'src', 'client.ts');
  const clientSrc = fs.existsSync(clientSrcTsx)
    ? clientSrcTsx
    : fs.existsSync(clientSrcTs)
      ? clientSrcTs
      : null;

  if (!serversOnly && clientSrc) {
    await buildPluginEntry({ role: 'client', source: clientSrc, output: path.join(distDir, 'client.mjs'), manifest });
  }

  if (!clientsOnly || clientSrc) {
    console.log(`[plugins] built ${manifest.id} (${path.basename(pluginDir)})`);
  }
}

async function main() {
  if (!fs.existsSync(pluginsRoot)) {
    console.log('[plugins] no plugins/ directory yet; skipping');
    return;
  }
  const entries = fs.readdirSync(pluginsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  const args = process.argv.slice(2);
  const clientsOnly = args[0] === '--client-only';
  const serversOnly = args[0] === '--server-only';
  const namedServers = serversOnly ? new Set(args.slice(1)) : null;
  if (namedServers && (!namedServers.size || [...namedServers].some((name) => !entries.some((item) => item.name === name)))) {
    throw new Error('Choose installed plugin directories for --server-only');
  }
  const outArg = serversOnly ? [] : clientsOnly ? args.slice(1) : args;
  if (outArg.length && (outArg.length !== 2 || outArg[0] !== '--output-root' || !outArg[1]?.trim())) {
    throw new Error('Usage: node scripts/build-plugins.mjs [--client-only] [--output-root <directory>]');
  }
  const productRoot = outArg.length ? path.resolve(outArg[1]) : pluginsRoot;
  for (const entry of entries) {
    if (namedServers && !namedServers.has(entry.name)) continue;
    await buildPlugin(path.join(pluginsRoot, entry.name), path.join(productRoot, entry.name), { clientsOnly, serversOnly });
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
