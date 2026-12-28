import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SettingsField } from '@stelaxis/plugin-sdk';
import * as ui from '../src/index.js';
import {
  Button, EmptyState, InfoTooltip, MetricSparkline, Modal, SchemaForm, StepWizard, VramBudgetBar,
  type MetricSparklinePoint, type StepWizardItem, type VramBudgetSegment,
} from '../src/index.js';

const UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_SRC_DIR = path.join(UI_ROOT, 'src');
const renderHtml = (node: React.ReactElement): string => renderToStaticMarkup(node);

function parseSvgRects(html: string): { x: number; width: number; fill: string }[] {
  return [...html.matchAll(/<rect\b([^>]*)\/?>/g)].map((match) => {
    const attrs = match[1] ?? '';
    return {
      x: Number(/x="([^"]+)"/.exec(attrs)?.[1] ?? '0'),
      width: Number(/width="([^"]+)"/.exec(attrs)?.[1] ?? '0'),
      fill: /fill="([^"]+)"/.exec(attrs)?.[1] ?? '',
    };
  });
}

const extractButtons = (html: string): string[] => [...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);

describe('@stelaxis/ui P03 public exports & lightweight zero-chart-lib boundary', () => {
  it('exports all 4 new components alongside existing components from index.ts', () => {
    const required = [
      'MetricSparkline', 'VramBudgetBar', 'StepWizard', 'InfoTooltip',
      'Button', 'Card', 'CardHeader', 'CardTitle', 'CardContent', 'StatusDot', 'Badge',
      'Input', 'Textarea', 'Select', 'Switch', 'SegmentedControl', 'Tabs', 'ProgressBar',
      'MetricCard', 'InspectorDrawer', 'Modal', 'EmptyState', 'TerminalLog', 'PathPickerInput',
      'SchemaForm', 'cn',
    ] as const;
    for (const key of required) expect(typeof ui[key], `missing export ${key}`).toBe('function');
  });

  it('uses pure SVG with zero heavy charting dependencies in packages/ui', () => {
    const banned = ['recharts', 'chart.js', 'echarts', 'plotly', 'apexcharts', 'highcharts', 'victory', 'nivo', 'd3-'];
    const pkgText = fs.readFileSync(path.join(UI_ROOT, 'package.json'), 'utf8').toLowerCase();
    for (const lib of banned) expect(pkgText.includes(lib), `banned dep ${lib}`).toBe(false);
    for (const name of fs.readdirSync(UI_SRC_DIR).filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))) {
      const text = fs.readFileSync(path.join(UI_SRC_DIR, name), 'utf8').toLowerCase();
      for (const lib of banned) expect(text.includes(lib), `${name} mentions ${lib}`).toBe(false);
    }
  });
});

describe('MetricSparkline pure SVG rendering & edge-case guards', () => {
  it('renders emptyText with role="img" and zero NaN for empty or all-non-finite inputs', () => {
    const emptyDefault = renderHtml(React.createElement(MetricSparkline, { points: [] }));
    expect([emptyDefault.includes('role="img"'), emptyDefault.includes('aria-label="暂无数据"'), emptyDefault.includes('暂无数据'), emptyDefault.includes('<svg')]).toEqual([true, true, true, false]);
    expect(emptyDefault).not.toMatch(/NaN|Infinity/);

    const customEmpty = renderHtml(React.createElement(MetricSparkline, {
      points: [{ x: Number.NaN, y: 1 }, { x: 1, y: Number.POSITIVE_INFINITY }, { x: Number.NEGATIVE_INFINITY, y: 0.5 }],
      emptyText: '等待采样',
    }));
    expect([customEmpty.includes('aria-label="等待采样"'), customEmpty.includes('等待采样'), customEmpty.includes('<svg')]).toEqual([true, true, false]);
    expect(customEmpty).not.toMatch(/NaN|Infinity/);
  });

  it('renders centered circle without NaN for single valid point', () => {
    const html = renderHtml(React.createElement(MetricSparkline, {
      points: [{ x: Number.NaN, y: 9 }, { x: 4, y: 0.42 }, { x: 5, y: Number.POSITIVE_INFINITY }],
      height: 64,
    }));
    for (const tok of ['role="img"', 'tabindex="0"', 'cx="120"', 'cy="32"', '0.42', 'tabular-nums']) expect(html).toContain(tok);
    expect(html).not.toContain('<path');
    expect(html).not.toMatch(/NaN|Infinity/);
  });

  it('renders flat constant-value and duplicate-x series cleanly without division-by-zero NaN', () => {
    const constantPts: MetricSparklinePoint[] = [{ x: 0, y: 1.25 }, { x: 1, y: 1.25 }, { x: 2, y: 1.25 }];
    const flatHtml = renderHtml(React.createElement(MetricSparkline, { points: constantPts }));
    for (const tok of ['<svg', '<path', 'stroke-dasharray="3 3"', '1.25']) expect(flatHtml).toContain(tok);
    expect(flatHtml).not.toMatch(/NaN|Infinity/);

    const sameXHtml = renderHtml(React.createElement(MetricSparkline, {
      points: [{ x: 10, y: 0.2 }, { x: 10, y: 0.8 }], height: -20,
    }));
    expect([sameXHtml.includes('height:64px'), sameXHtml.includes('<path')]).toEqual([true, true]);
    expect(sameXHtml).not.toMatch(/NaN|Infinity/);
  });

  it('filters NaN/Infinity, sorts by x, applies valueFormatter, accentColor, and dual-theme vars', () => {
    const html = renderHtml(React.createElement(MetricSparkline, {
      points: [
        { x: 30, y: 0.25 }, { x: Number.NaN, y: 99 }, { x: 10, y: 1.5 },
        { x: 20, y: Number.NEGATIVE_INFINITY }, { x: 20, y: 0.8 },
      ],
      accentColor: 'var(--stelaxis-green)',
      valueFormatter: (y) => `${y.toFixed(2)} loss`,
      height: 80,
    }));
    for (const tok of ['role="img"', 'tabindex="0"', '共 3 点', '0.25 loss', 'stroke="var(--stelaxis-green)"', 'var(--stelaxis-surface)', 'var(--stelaxis-border)', 'tabular-nums']) {
      expect(html).toContain(tok);
    }
    expect(html).toMatch(/<path\b[^>]*d="M\s+[\d.]+\s+[\d.]+/);
    expect(html).not.toMatch(/NaN|Infinity/);
  });
});

describe('VramBudgetBar thresholds, clamping, extreme inputs & ARIA meter', () => {
  const segments: VramBudgetSegment[] = [
    { label: '底模', gb: 10, tone: 'accent' },
    { label: '批次开销', gb: 4, tone: 'neutral' },
    { label: '采样缓冲', gb: 2, tone: 'warning' },
  ];

  it('renders normal <=85% state with segment fills, legend, role="meter", and tabular-nums', () => {
    const html = renderHtml(React.createElement(VramBudgetBar, { estimatedGb: 16, capacityGb: 24, segments }));
    for (const tok of [
      'role="meter"', 'aria-valuemin="0"', 'aria-valuemax="24"', 'aria-valuenow="16"',
      '16.0 / 24.0 GB', '正常', 'tabular-nums', '底模', '批次开销', '采样缓冲',
      'var(--stelaxis-accent)', 'var(--stelaxis-border-strong)', 'var(--stelaxis-amber)',
    ]) expect(html).toContain(tok);

    const exact85 = renderHtml(React.createElement(VramBudgetBar, { estimatedGb: 20.4, capacityGb: 24 }));
    expect([exact85.includes('正常'), exact85.includes('接近上限')]).toEqual([true, false]);
  });

  it('switches to amber warning state for 86%-100% usage', () => {
    for (const est of [21, 24]) {
      const html = renderHtml(React.createElement(VramBudgetBar, { estimatedGb: est, capacityGb: 24, segments }));
      expect([html.includes('接近上限'), html.includes('var(--stelaxis-amber)')]).toEqual([true, true]);
      const bars = parseSvgRects(html).slice(1);
      expect(bars.length).toBeGreaterThan(0);
      expect(bars.every((r) => r.fill === 'var(--stelaxis-amber)')).toBe(true);
    }
  });

  it('switches to red over-limit state >100%, shows overflow text, and clamps SVG bar width <=100%', () => {
    const overSegments: VramBudgetSegment[] = [{ label: '底模', gb: 20, tone: 'accent' }, { label: '批次', gb: 16, tone: 'warning' }];
    const html = renderHtml(React.createElement(VramBudgetBar, { estimatedGb: 28, capacityGb: 24, segments: overSegments }));
    for (const tok of ['超出 4.0 GB', 'var(--stelaxis-red)', 'aria-valuenow="24"', 'aria-valuemax="24"']) expect(html).toContain(tok);
    const rects = parseSvgRects(html);
    expect(rects).toHaveLength(3);
    for (const r of rects.slice(1)) {
      expect(r.fill).toBe('var(--stelaxis-red)');
      expect(Number.isFinite(r.x) && r.x >= 0 && Number.isFinite(r.width) && r.width >= 0).toBe(true);
      expect(r.x + r.width).toBeLessThanOrEqual(100.001);
    }
    expect(renderHtml(React.createElement(VramBudgetBar, { estimatedGb: 24.02, capacityGb: 24 }))).toContain('超出 &lt;0.1 GB');
  });

  it('guards capacityGb<=0, negative values, NaN, Infinity, and invalid segments without NaN or overflow', () => {
    const cases = [
      { estimatedGb: 12, capacityGb: 0 },
      { estimatedGb: 0, capacityGb: 0 },
      { estimatedGb: -5, capacityGb: -16 },
      { estimatedGb: Number.NaN, capacityGb: Number.NaN },
      { estimatedGb: Number.POSITIVE_INFINITY, capacityGb: 24 },
      {
        estimatedGb: 10, capacityGb: 24,
        segments: [
          { label: '无效负值', gb: -4, tone: 'accent' as const },
          { label: '无效NaN', gb: Number.NaN, tone: 'neutral' as const },
          { label: '无效零', gb: 0, tone: 'warning' as const },
        ],
      },
    ];
    for (const props of cases) {
      const html = renderHtml(React.createElement(VramBudgetBar, props));
      expect(html).not.toMatch(/NaN|Infinity/);
      for (const r of parseSvgRects(html)) {
        expect(Number.isFinite(r.x) && r.x >= 0 && Number.isFinite(r.width) && r.width >= 0).toBe(true);
        expect(r.x + r.width).toBeLessThanOrEqual(100.001);
      }
    }
    expect(renderHtml(React.createElement(VramBudgetBar, { estimatedGb: 0, capacityGb: 0 }))).toContain('容量超限');
    expect(renderHtml(React.createElement(VramBudgetBar, { estimatedGb: Number.POSITIVE_INFINITY, capacityGb: 24 }))).toContain('超出上限');
    expect(renderHtml(React.createElement(VramBudgetBar, {
      estimatedGb: 10, capacityGb: 24, segments: [{ label: '负值', gb: -1, tone: 'accent' }],
    }))).not.toContain('负值');
  });
});

describe('StepWizard rendering, clamping, badges & navigation availability', () => {
  const threeSteps: StepWizardItem[] = [
    { id: 'dataset', label: '准备数据' },
    { id: 'config', label: '配置参数', badge: '24 GB' },
    { id: 'launch', label: '启动训练' },
  ];

  it('returns empty output when steps is empty', () => {
    expect(renderHtml(React.createElement(StepWizard, { steps: [], activeStep: 0 }))).toBe('');
  });

  it('renders 3 steps with aria-current="step", past step clickable, and future step disabled', () => {
    const html = renderHtml(React.createElement(StepWizard, { steps: threeSteps, activeStep: 1, onStepChange: () => {} }));
    for (const tok of ['<nav aria-label="步骤向导"', '<ol', 'tabular-nums']) expect(html).toContain(tok);
    const buttons = extractButtons(html);
    expect(buttons).toHaveLength(3);
    expect([buttons[0]?.includes('disabled=""'), buttons[0]?.includes('<svg'), buttons[0]?.includes('var(--stelaxis-green)')]).toEqual([false, true, true]);
    expect([buttons[1]?.includes('aria-current="step"'), buttons[1]?.includes('disabled=""'), buttons[1]?.includes('24 GB')]).toEqual([true, true, true]);
    expect([buttons[2]?.includes('disabled=""'), buttons[2]?.includes('aria-current="step"')]).toEqual([true, false]);
  });

  it('clamps out-of-range activeStep values and renders explicit completed/warning/error badges', () => {
    for (const [raw, expectedIdx] of [[-5, 0], [Number.NaN, 0], [99, 2], [Number.POSITIVE_INFINITY, 2], [1.9, 1]] as const) {
      const buttons = extractButtons(renderHtml(React.createElement(StepWizard, { steps: threeSteps, activeStep: raw })));
      expect(buttons[expectedIdx]).toContain('aria-current="step"');
    }
    const statusSteps: StepWizardItem[] = [
      { id: 's1', label: '步骤一', status: 'completed', badge: '通过' },
      { id: 's2', label: '步骤二', status: 'warning', badge: '显存紧' },
      { id: 's3', label: '步骤三', status: 'error', badge: '缺密钥' },
    ];
    const html = renderHtml(React.createElement(StepWizard, { steps: statusSteps, activeStep: 1, onStepChange: () => {} }));
    for (const tok of ['var(--stelaxis-green)', 'var(--stelaxis-amber)', 'var(--stelaxis-red)', '通过', '显存紧', '缺密钥']) expect(html).toContain(tok);
  });
});

describe('InfoTooltip, EmptyState, Modal, Button & SchemaForm P03 rendering contracts', () => {
  it('renders null for empty InfoTooltip content and compact accessible ? button when non-empty', () => {
    for (const content of ['', '   ', null, undefined, false, [], [' ', null]] as React.ReactNode[]) {
      expect(renderHtml(React.createElement(InfoTooltip, { content }))).toBe('');
    }
    const html = renderHtml(React.createElement(InfoTooltip, { content: '详细参数说明', label: '超时说明', side: 'bottom' }));
    for (const tok of ['type="button"', 'aria-label="超时说明"', 'aria-expanded="false"', '<svg', 'var(--stelaxis-text-muted)']) expect(html).toContain(tok);
    expect(html).not.toContain('role="tooltip"');
  });

  it('wraps full EmptyState copy and preserves Button labels and Modal close protection', () => {
    const emptyHtml = renderHtml(React.createElement(EmptyState, {
      title: '暂无任务', description: '导入数据集或启动训练后在此查看进度', action: React.createElement(Button, null, '新建'),
    }));
    for (const tok of ['[overflow-wrap:anywhere]', 'title="导入数据集或启动训练后在此查看进度"', '>导入数据集或启动训练后在此查看进度</p>', 'whitespace-nowrap']) expect(emptyHtml).toContain(tok);
    expect(emptyHtml).not.toMatch(/<p\b[^>]*\btruncate\b/);

    expect(renderHtml(React.createElement(Modal, { open: false, title: '隐藏', onClose: () => {}, children: 'x' }))).toBe('');
    const locked = renderHtml(React.createElement(Modal, {
      open: true, title: '正在停卡', onClose: () => {}, closeDisabled: true, children: '执行中',
    }));
    expect([locked.includes('role="dialog"'), locked.includes('aria-modal="true"')]).toEqual([true, true]);
    expect(locked).toMatch(/<button\b[^>]*disabled=""[^>]*aria-label="关闭弹窗"|<button\b[^>]*aria-label="关闭弹窗"[^>]*disabled=""/);
  });

  it('moves SchemaForm descriptions into InfoTooltip, extracts number units, masks __REDACTED__, and renders errors', () => {
    const fields: SettingsField[] = [
      { key: 'timeout', label: '自动停卡（分钟，空=不限）', description: '超过设定时长后自动释放云端实例', type: 'number', defaultValue: 60 },
      { key: 'apiKey', label: '访问密钥', description: '仅保存在本机凭据库', type: 'password', secret: true },
      { key: 'outDir', label: '输出目录', type: 'folder', placeholder: '/out' },
    ];
    const html = renderHtml(React.createElement(SchemaForm, {
      fields, values: { timeout: 90, apiKey: '__REDACTED__', outDir: '' },
      onChange: () => {}, onPickFolder: async () => '/picked',
      errors: { timeout: '须为正整数', outDir: '目录不能为空' },
    }));
    expect(html).not.toMatch(/<p\b[^>]*>[^<]*超过设定时长后自动释放云端实例/);
    expect(html).not.toMatch(/<p\b[^>]*>[^<]*仅保存在本机凭据库/);
    for (const tok of [
      'aria-label="自动停卡（分钟，空=不限）说明"', 'aria-label="访问密钥说明"',
      '>自动停卡</label>', '>分钟</span>', 'tabular-nums', 'placeholder="已安全保存（留空保持不变）"',
      '>清除</button>', 'role="alert"', '须为正整数', '目录不能为空', 'aria-invalid="true"', 'var(--stelaxis-red)',
    ]) expect(html).toContain(tok);
    expect(html).not.toContain('value="__REDACTED__"');
  });
});
