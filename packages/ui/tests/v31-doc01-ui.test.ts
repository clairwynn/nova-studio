import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import type { SettingsField } from '@stelaxis/plugin-sdk';
import { StepWizard } from '../src/StepWizard.js';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
interface VNode { type: unknown; props?: Record<string, unknown> }
interface Slot { states: unknown[]; memos: { deps?: unknown[]; value: unknown }[]; effects: (unknown[] | undefined)[]; cleanups: ((() => void) | undefined)[]; si: number; mi: number; ei: number; idSeq: number; pending: (() => void)[] }

const isVNode = (v: unknown): v is VNode => typeof v === 'object' && v !== null && 'type' in v;
const textOf = (n: unknown): string => typeof n === 'string' || typeof n === 'number' ? String(n) : Array.isArray(n) ? n.map(textOf).join('') : isVNode(n) ? textOf(n.props?.children) : '';
const findNodes = (root: unknown, pred: (n: VNode) => boolean): VNode[] => {
  const out: VNode[] = [];
  const walk = (n: unknown): void => { if (Array.isArray(n)) { n.forEach(walk); return; } if (!isVNode(n)) return; if (pred(n)) out.push(n); walk(n.props?.children); };
  walk(root);
  return out;
};

function createHost() {
  let slot: Slot | null = null;
  const changed = (a?: unknown[], b?: unknown[]) => !a || !b || a.length !== b.length || b.some((v, i) => !Object.is(v, a[i]));
  const react = {
    useState<T>(init: T | (() => T)): [T, (next: T | ((p: T) => T)) => void] {
      const s = slot!; const k = s.si++;
      if (!(k in s.states)) s.states[k] = typeof init === 'function' ? (init as () => T)() : init;
      return [s.states[k] as T, (v) => { s.states[k] = typeof v === 'function' ? (v as (p: T) => T)(s.states[k] as T) : v; }];
    },
    useRef<T>(init: T): { current: T } { return react.useState({ current: init })[0]; },
    useId: () => react.useState(() => `:r${slot!.idSeq++}:`)[0],
    useMemo<T>(fn: () => T, deps?: unknown[]): T {
      const s = slot!; const k = s.mi++;
      if (!s.memos[k] || changed(s.memos[k]?.deps, deps)) s.memos[k] = { deps, value: fn() };
      return s.memos[k]!.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T { return react.useMemo(() => fn, deps); },
    useEffect(fn: () => void | (() => void), deps?: unknown[]): void {
      const s = slot!; const k = s.ei++;
      if (changed(s.effects[k], deps)) { s.effects[k] = deps; s.pending.push(() => { s.cleanups[k]?.(); const c = fn(); s.cleanups[k] = typeof c === 'function' ? c : undefined; }); }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]): void { react.useEffect(fn, deps); },
  };
  const jsx = (type: unknown, props?: Record<string, unknown>): VNode => ({ type, props });
  const cache = new Map<string, Record<string, unknown>>();
  const load = (file: string): Record<string, unknown> => {
    if (cache.has(file)) return cache.get(file)!;
    const code = ts.transpileModule(fs.readFileSync(path.join(SRC_DIR, file), 'utf8'), {
      fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    }).outputText;
    const mod: Record<string, unknown> = {};
    cache.set(file, mod);
    const req = (id: string): unknown => {
      if (id === 'react') return { __esModule: true, default: react, ...react };
      if (id === 'react-dom') return { createPortal: (c: unknown) => c };
      if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
      if (id === 'lucide-react') return { X: 'X', FolderOpen: 'FolderOpen' };
      if (id === './components.js') return load('components.tsx');
      if (id === './overlays.js') return load('overlays.tsx');
      if (id === './InfoTooltip.js') return load('InfoTooltip.tsx');
      throw new Error(`unexpected require(${id})`);
    };
    (new Function('exports', 'require', code) as (e: Record<string, unknown>, r: (id: string) => unknown) => void)(mod, req);
    return mod;
  };
  const instance = () => {
    const s: Slot = { states: [], memos: [], effects: [], cleanups: [], si: 0, mi: 0, ei: 0, idSeq: 0, pending: [] };
    return {
      render: (fn: () => unknown) => {
        s.si = 0; s.mi = 0; s.ei = 0; s.pending = [];
        const prev = slot; slot = s;
        let out: unknown;
        try { out = fn(); } finally { slot = prev; }
        for (const run of s.pending) run();
        return out;
      },
      unmount: () => { for (const c of s.cleanups) c?.(); },
    };
  };
  return { load, instance };
}

describe('Doc 01 packages/ui contracts: overlay z-index, SchemaForm scientific draft, StepWizard tokens, TerminalLog bounds', () => {
  it('assigns monotonic overlay z-index 100 + index*2, re-indexes on close, and caps strictly below toast 300', () => {
    const host = createHost();
    const { useOverlayLayer } = host.load('overlays.tsx') as { useOverlayLayer: (opts: { open: boolean; containerRef: { current: unknown } }) => void };
    const mkWrapper = () => {
      const props = new Map<string, string>();
      const wrapper = { style: { setProperty: (k: string, v: string) => props.set(k, v) }, props };
      const container = { closest: (sel: string) => (sel === '[data-stelaxis-overlay]' ? wrapper : null), focus: () => {}, contains: () => false };
      return { wrapper, container };
    };
    const layers = Array.from({ length: 3 }, () => ({ inst: host.instance(), dom: mkWrapper(), open: true }));
    const drawAll = () => layers.forEach((l) => l.inst.render(() => useOverlayLayer({ open: l.open, containerRef: { current: l.dom.container } })));
    try {
      drawAll();
      expect(layers.map((l) => l.dom.wrapper.props.get('z-index'))).toEqual(['100', '102', '104']);
      layers[1]!.open = false;
      drawAll();
      expect([layers[0]!.dom.wrapper.props.get('z-index'), layers[2]!.dom.wrapper.props.get('z-index')]).toEqual(['100', '102']);
      const deep = Array.from({ length: 105 }, () => ({ inst: host.instance(), dom: mkWrapper() }));
      try {
        deep.forEach((l) => l.inst.render(() => useOverlayLayer({ open: true, containerRef: { current: l.dom.container } })));
        expect(Number(deep.at(-1)!.dom.wrapper.props.get('z-index'))).toBe(298);
        expect(Number(deep.at(-1)!.dom.wrapper.props.get('z-index'))).toBeLessThan(300);
      } finally { deep.forEach((l) => l.inst.unmount()); }
    } finally { layers.forEach((l) => l.inst.unmount()); }
  });

  it('preserves scientific notation & zero-decimal drafts in SchemaForm and reverts invalid text on blur', () => {
    const host = createHost();
    const { SchemaForm } = host.load('schemaForm.tsx') as { SchemaForm: (p: Record<string, unknown>) => VNode };
    const inst = host.instance();
    const fields: SettingsField[] = [
      { key: 'lr', label: '学习率', type: 'number', defaultValue: 0.001 },
      { key: 'flag', label: '启用混合精度', type: 'boolean', defaultValue: true },
    ];
    let values: Record<string, unknown> = { lr: 0.001, flag: true };
    const draw = () => inst.render(() => SchemaForm({ fields, values, onChange: (k: string, v: unknown) => { values = { ...values, [k]: v }; } })) as VNode;
    const numInput = () => findNodes(draw(), (n) => n.props?.inputMode === 'decimal')[0]!;
    const type = (value: string) => (numInput().props?.onChange as (e: { target: { value: string } }) => void)({ target: { value } });

    for (const step of ['1', '1e', '1e-']) { type(step); expect(numInput().props?.value).toBe(step); }
    expect(values.lr).toBe(1);
    type('1e-4');
    expect([numInput().props?.value, values.lr]).toEqual(['1e-4', 0.0001]);
    (numInput().props?.onBlur as () => void)();
    expect(numInput().props?.value).toBe('0.0001');

    for (const step of ['0', '0.', '0.0']) { type(step); expect(numInput().props?.value).toBe(step); }
    type('0.05');
    expect([numInput().props?.value, values.lr]).toEqual(['0.05', 0.05]);

    type('abc');
    expect([numInput().props?.value, values.lr]).toEqual(['abc', 0.05]);
    (numInput().props?.onBlur as () => void)();
    expect(numInput().props?.value).toBe('0.05');

    const tree = draw();
    const lrLabel = findNodes(tree, (n) => n.type === 'label' && textOf(n) === '学习率')[0]!;
    const flagLabel = findNodes(tree, (n) => n.type === 'label' && textOf(n) === '启用混合精度')[0]!;
    const sw = findNodes(tree, (n) => n.props?.ariaLabel === '启用混合精度')[0]!;
    expect(numInput().props?.id).toBe(lrLabel.props?.htmlFor);
    expect(sw.props?.id).toBe(flagLabel.props?.htmlFor);
  });

  it('uses CSS token variables with zero hardcoded rgba() in StepWizard', () => {
    const src = fs.readFileSync(path.join(SRC_DIR, 'StepWizard.tsx'), 'utf8');
    expect(src).not.toMatch(/rgba\s*\(/i);
    const html = renderToStaticMarkup(React.createElement(StepWizard, {
      activeStep: 0,
      steps: [
        { id: '1', label: 'A', status: 'active', badge: '1' },
        { id: '2', label: 'B', status: 'completed', badge: '2' },
        { id: '3', label: 'C', status: 'warning', badge: '3' },
        { id: '4', label: 'D', status: 'error', badge: '4' },
      ],
    }));
    for (const tok of ['--stelaxis-accent-soft', '--stelaxis-green-soft', '--stelaxis-amber-soft', '--stelaxis-red-soft']) {
      expect(html).toContain(tok);
    }
  });

  it('enforces TerminalLog <=40px stickiness threshold and bounded rows even at clientHeight 0', () => {
    const host = createHost();
    const { TerminalLog } = host.load('TerminalLog.tsx') as { TerminalLog: (p: Record<string, unknown>) => VNode };
    const inst = host.instance();
    let lines = Array.from({ length: 10_000 }, (_, i) => ({ seq: i + 1, message: `line-${i + 1}` }));
    const draw = () => inst.render(() => TerminalLog({ lines })) as VNode;
    const rowsOf = (tree: VNode) => findNodes(tree, (n) => n.props?.role === 'listitem');

    let pos = 0;
    const el = {
      clientHeight: 0,
      scrollHeight: 200_000,
      get scrollTop() { return pos; },
      set scrollTop(v: number) { pos = Math.max(0, Math.min(v, this.scrollHeight - (this.clientHeight || 360))); },
    };
    let tree = draw();
    (tree.props?.ref as { current: unknown }).current = el;
    lines = [...lines, { seq: 10_001, message: 'zero-height-safe' }];
    tree = draw();
    expect(rowsOf(tree).length).toBeGreaterThan(10);
    expect(rowsOf(tree).length).toBeLessThanOrEqual(26);

    el.clientHeight = 360;
    el.scrollHeight = lines.length * 20;
    const scrollTo = (top: number) => { el.scrollTop = top; (tree.props?.onScroll as (e: unknown) => void)({ currentTarget: el }); };

    // Middle-offset fractional scroll keeps listitems <= 25 (<= 27 total DOM elements <= 28).
    scrollTo(100_005);
    expect(rowsOf(draw()).length).toBeLessThanOrEqual(25);

    // Distance = 41px (>40px): stops following bottom.
    scrollTo(el.scrollHeight - el.clientHeight - 41);
    const pinned = el.scrollTop;
    lines = [...lines, { seq: 10_002, message: 'stay-put' }];
    el.scrollHeight = lines.length * 20;
    draw();
    expect(el.scrollTop).toBe(pinned);

    // Distance = 40px (<=40px): resumes following bottom.
    scrollTo(el.scrollHeight - el.clientHeight - 40);
    lines = [...lines, { seq: 10_003, message: 'auto-follow' }];
    el.scrollHeight = lines.length * 20;
    draw();
    expect(el.scrollTop).toBe(el.scrollHeight - el.clientHeight);
    inst.unmount();
  });
});
