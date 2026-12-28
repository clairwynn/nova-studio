import type { PluginDescriptor } from '@stelaxis/plugin-sdk';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { PluginsPage } from '../src/pages/PluginsPage.js';

function entry(id: string, apiVersion: '1' | '2' | '3', sourceType: PluginDescriptor['sourceType']): PluginDescriptor {
  return {
    manifest: {
      id, apiVersion, name: id, version: '1.0.0', category: 'utility', description: '离线示例',
      entry: { server: 'dist/server.mjs' }, contributes: { group: 'system', navItems: [], topbarWidget: false, settings: [] },
      permissions: [],
    },
    sourceType, sourcePath: '/fixture/addons/' + id, enabled: false, status: 'disabled', lastError: null, loadedAt: null,
  };
}

describe('P19 external plugin management actions', () => {
  it('shows all supported APIs and a pending settings migration, with actions only on external cards', () => {
    const plugins = [
      entry('ext.compat-check', '1', 'user'),
      entry('ext.native-check', '2', 'user'),
      entry('ext.native-current', '3', 'user'),
      entry('fixture.internal', '3', 'builtin'),
    ];
    const html = renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(PluginsPage, {
      plugins, onRefresh: () => {},
      compatibility: { 'ext.native-check': { api: 'native-v2', settings: 'migration-pending' } },
    })));
    expect(html).toContain('兼容 v1');
    expect(html).toContain('接口 v2');
    expect(html.match(/接口 v3/g)).toHaveLength(2);
    expect(html).toContain('设置待迁移');
    expect(html).toContain('请只安装你信任的来源');
    expect(html.match(/导出诊断/g)).toHaveLength(3);
    expect(html.match(/更新插件/g)).toHaveLength(3);
    expect(html).not.toContain('role="dialog"');
  });
});
