import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import type { PluginDescriptor } from '@stelaxis/plugin-sdk';
import { SpotlightModal } from '../src/components/SpotlightModal.js';
import { installPluginHostGlobals } from '../src/lib/pluginHost.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC = path.resolve(HERE, '../src');
const REPO_ROOT = path.resolve(HERE, '../../..');
const BUILD_PLUGINS_PATH = path.join(REPO_ROOT, 'scripts/build-plugins.mjs');

const LEGACY_UI_EXPORTS = [
  'Button',
  'Card',
  'CardHeader',
  'CardTitle',
  'CardContent',
  'Badge',
  'StatusDot',
  'Input',
  'PathPickerInput',
  'Textarea',
  'Select',
  'Switch',
  'SegmentedControl',
  'Tabs',
  'InspectorDrawer',
  'Modal',
  'EmptyState',
  'TerminalLog',
  'MetricCard',
  'SchemaForm',
  'ProgressBar',
  'cn',
] as const;

const NEW_P03_UI_EXPORTS = ['MetricSparkline', 'VramBudgetBar', 'StepWizard', 'InfoTooltip'] as const;

// Build forbidden IDs dynamically so this test file itself stays free of literal plugin IDs.
const FORBIDDEN_HOST_PLUGIN_IDS = [
  ['stelaxis', 'trainer-studio'].join('.'),
  ['stelaxis', 'workload-comfyui'].join('.'),
  ['stelaxis', 'provider-colab'].join('.'),
  ['stelaxis', 'dataset-studio'].join('.'),
  ['stelaxis', 'storage-cloud'].join('.'),
  ['stelaxis', 'workflow-automation'].join('.'),
];

function walkFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkFiles(full));
    else if (/\.(ts|tsx|js|jsx|mjs|css)$/.test(entry.name)) results.push(full);
  }
  return results;
}

function readWebSrc(relPath: string): string {
  return fs.readFileSync(path.join(WEB_SRC, relPath), 'utf8');
}

function parseTsx(relPath: string): ts.SourceFile {
  const abs = path.join(WEB_SRC, relPath);
  return ts.createSourceFile(abs, fs.readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function findJsxOpenings(sf: ts.SourceFile, tagName: string): ts.JsxOpeningLikeElement[] {
  const out: ts.JsxOpeningLikeElement[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      node.tagName.getText(sf) === tagName
    ) {
      out.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function getAttr(opening: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | undefined {
  return opening.attributes.properties.find(
    (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && ts.isIdentifier(p.name) && p.name.text === name,
  );
}

function extractUiShimNames(scriptSource: string): string[] {
  const match = /args\.path\s*===\s*'@stelaxis\/ui'[\s\S]*?export\s+const\s*\{([^}]+)\}\s*=\s*mod/.exec(scriptSource);
  if (!match) return [];
  return match[1]!
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function makeSpotPlugin(id: string, name: string, status: 'active' | 'disabled' | 'error'): PluginDescriptor {
  return {
    manifest: {
      id,
      name,
      version: '1.0.0',
      apiVersion: '2',
      category: 'utility',
      description: `${name}说明文本用于验证命令面板动态发现`,
      entry: { client: 'dist/client.mjs' },
      contributes: {
        group: 'system',
        navItems: [
          {
            id: 'main',
            label: `${name}入口`,
            description: `${name}页面说明`,
            path: `/p/${id}`,
            icon: 'Puzzle',
            order: 10,
            section: 'system',
          },
        ],
        topbarWidget: false,
        settings: [],
      },
      permissions: [],
    },
    sourceType: 'user',
    sourcePath: `/fixtures/${id}`,
    enabled: status !== 'disabled',
    status,
    lastError: status === 'error' ? 'boom' : null,
    loadedAt: status === 'active' ? 1 : null,
  };
}

describe('plugin host UI exposure and build-plugins shim compatibility', () => {
  const prevHost = globalThis.__STELAXIS_HOST__;
  afterEach(() => {
    globalThis.__STELAXIS_HOST__ = prevHost;
  });

  it('exposes all 4 new P03 components and all 22 legacy @stelaxis/ui exports on __STELAXIS_HOST__.ui', async () => {
    await installPluginHostGlobals();
    expect(globalThis.__STELAXIS_HOST__).toBeDefined();
    const uiMap = globalThis.__STELAXIS_HOST__!.ui as Record<string, unknown>;
    for (const name of [...LEGACY_UI_EXPORTS, ...NEW_P03_UI_EXPORTS]) {
      expect(uiMap[name], `missing __STELAXIS_HOST__.ui.${name}`).toBeDefined();
      expect(['function', 'object']).toContain(typeof uiMap[name]);
    }
  });

  it('keeps scripts/build-plugins.mjs @stelaxis/ui shim aligned with new and legacy exports', () => {
    const script = fs.readFileSync(BUILD_PLUGINS_PATH, 'utf8');
    const exported = extractUiShimNames(script);
    expect(exported.length).toBeGreaterThanOrEqual(LEGACY_UI_EXPORTS.length + NEW_P03_UI_EXPORTS.length);
    for (const name of [...LEGACY_UI_EXPORTS, ...NEW_P03_UI_EXPORTS]) {
      expect(exported, `scripts/build-plugins.mjs missing @stelaxis/ui export ${name}`).toContain(name);
    }
  });
});

describe('apps/web/src static redlines', () => {
  const files = walkFiles(WEB_SRC);

  it('contains zero hardcoded official plugin IDs across apps/web/src', () => {
    const hits: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      for (const id of FORBIDDEN_HOST_PLUGIN_IDS) {
        if (text.includes(id)) hits.push(`${path.relative(WEB_SRC, file)} -> ${id}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('introduces zero setInterval polling in apps/web/src', () => {
    const hits: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      if (/\bsetInterval\s*\(/.test(text)) hits.push(path.relative(WEB_SRC, file));
    }
    expect(hits).toEqual([]);
  });

  it('uses type-only imports for @stelaxis/plugin-sdk across apps/web/src to prevent Zod bundling', () => {
    const hits: string[] = [];
    for (const file of files) {
      if (!/\.(ts|tsx)$/.test(file)) continue;
      const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      for (const st of sf.statements) {
        if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || st.moduleSpecifier.text !== '@stelaxis/plugin-sdk') continue;
        const clause = st.importClause;
        const typeOnly = Boolean(clause && (clause.isTypeOnly || (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every((el) => el.isTypeOnly))));
        if (!typeOnly) hits.push(path.relative(WEB_SRC, file));
      }
    }
    expect(hits).toEqual([]);
  });
});

describe('host pages and modals UX/security contracts', () => {
  it('DashboardPage removes legacy subtitle, uses isActiveRunStatus, and stays read-only', () => {
    const src = readWebSrc('pages/DashboardPage.tsx');
    expect(src).not.toContain('纯云端算力编排与动态热插拔插件工作台');
    expect(src).not.toContain('ACTIVE_SET');
    expect(src).toContain('isActiveRunStatus');
    expect(src).toContain('resolveMainTracks');
    expect(src).not.toMatch(/method\s*:\s*['"](POST|PUT|DELETE|PATCH)['"]/i);
  });

  it('PluginsPage supports 6-group filtering, ?group=, 409 guard, and closeDisabled modals', () => {
    const src = readWebSrc('pages/PluginsPage.tsx');
    const sf = parseTsx('pages/PluginsPage.tsx');
    expect(src).not.toContain('运行时动态热插拔架构');
    expect(src).toContain('useSearchParams');
    expect(src).toContain('resolvePluginGroupsWithFallback');
    expect(src).toContain('summarizeDescription');
    expect(src).toContain('InfoTooltip');
    expect(src).toContain('PLUGIN_IN_USE');
    expect(src).toContain('409');

    const modals = findJsxOpenings(sf, 'Modal');
    expect(modals.length).toBeGreaterThanOrEqual(2);
    for (const modal of modals) {
      expect(getAttr(modal, 'closeDisabled')?.getText(sf)).toContain('busyId !== null');
      expect(getAttr(modal, 'onConfirm')).toBeUndefined();
    }
  });

  it('SettingsPage removes legacy subtitle and wires InfoTooltip, secret redaction, dirtyKeys, and inline errors', () => {
    const src = readWebSrc('pages/SettingsPage.tsx');
    expect(src).not.toContain('所有路径与密钥仅保存于本机 SQLite');
    expect(src).toContain('InfoTooltip');
    expect(src).toContain('__REDACTED__');
    expect(src).toContain('dirtyKeys');
    expect(src).toContain('role="alert"');
    expect(src).toContain('errors={');
    expect(src).toContain('savingScopes.has(id)');
    expect(src).toContain('disabled={busy} aria-busy={busy}');
  });

  it('QuitGuardModal passes closeDisabled and never binds dangerous Enter onConfirm', () => {
    const sf = parseTsx('components/QuitGuardModal.tsx');
    const modals = findJsxOpenings(sf, 'Modal');
    expect(modals).toHaveLength(1);
    const closeDisabled = getAttr(modals[0]!, 'closeDisabled');
    expect(closeDisabled?.getText(sf)).toContain('stopping || confirming');
    expect(getAttr(modals[0]!, 'onConfirm')).toBeUndefined();
  });

  it('AppShell groups via resolveSidebarGroups, respects hiddenInSidebar, and keeps core chrome', () => {
    const src = readWebSrc('components/AppShell.tsx');
    expect(src).toContain('resolveSidebarGroups');
    expect(src).toContain('/plugins');
    expect(src).toContain('/settings');
    expect(src).toContain('QuitGuardEntry');
    expect(src).toContain('PluginTopbarSlot');
    expect(src).toContain('SpotlightModal');
    expect(src).not.toContain('切换 Apple 浅色模式');
  });

  it('SpotlightModal enforces ARIA, IME safety, Escape stopPropagation, and active-only dynamic items', () => {
    const src = readWebSrc('components/SpotlightModal.tsx');
    expect(src).toContain('isComposing');
    expect(src).toContain('keyCode === 229');
    expect(src).toContain('stopPropagation');
    expect(src).not.toContain('切换为深空暗黑主题');
    expect(src).not.toContain('切换为 Apple 浅色极简主题');

    const html = renderToStaticMarkup(
      React.createElement(SpotlightModal, {
        open: true,
        onClose: () => {},
        plugins: [
          makeSpotPlugin('acme.ok', '正常插件', 'active'),
          makeSpotPlugin('acme.off', '停用插件', 'disabled'),
          makeSpotPlugin('acme.err', '异常插件', 'error'),
        ],
        onNavigate: () => {},
        onScanPlugins: () => {},
      }),
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-label="命令面板"');
    expect(html).toContain('role="listbox"');
    expect(html).toContain('role="option"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('正常插件入口');
    expect(html).not.toContain('停用插件入口');
    expect(html).not.toContain('异常插件入口');
  });
});
