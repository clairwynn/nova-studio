import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import type { SettingsField } from '@stelaxis/plugin-sdk';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const REDACTED = '__REDACTED__';

interface VNode {
  type: unknown;
  props?: Record<string, unknown>;
}

type SchemaFormFn = (props: {
  fields: SettingsField[];
  values: Record<string, unknown>;
  savedValues?: Record<string, unknown>;
  onChange: (key: string, value: unknown) => void;
  onPickFolder?: (title?: string) => Promise<string | null>;
  onPickFile?: (title?: string) => Promise<string | null>;
  errors?: Record<string, string>;
}) => VNode;

const isVNode = (v: unknown): v is VNode => typeof v === 'object' && v !== null && 'type' in v;

const textOf = (n: unknown): string => {
  if (typeof n === 'string' || typeof n === 'number') return String(n);
  if (Array.isArray(n)) return n.map(textOf).join('');
  return isVNode(n) ? textOf(n.props?.children) : '';
};

function findNodes(root: unknown, pred: (node: VNode) => boolean): VNode[] {
  const out: VNode[] = [];
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) {
      n.forEach(walk);
      return;
    }
    if (!isVNode(n)) return;
    if (pred(n)) out.push(n);
    walk(n.props?.children);
  };
  walk(root);
  return out;
}

function createRuntime() {
  const states: unknown[] = [];
  const memos: { deps: unknown[] | undefined; value: unknown }[] = [];
  const effectDeps: (unknown[] | undefined)[] = [];
  const cleanups: ((() => void) | undefined)[] = [];
  let [si, mi, ei, idSeq] = [0, 0, 0, 0];
  let pending: (() => void)[] = [];
  let stateDirty = false;
  const changed = (a: unknown[] | undefined, b: unknown[] | undefined): boolean =>
    !a || !b || a.length !== b.length || b.some((v, i) => !Object.is(v, a[i]));

  const react = {
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const k = si++;
      if (!(k in states)) states[k] = typeof init === 'function' ? (init as () => T)() : init;
      return [
        states[k] as T,
        (v) => {
          const prev = states[k] as T;
          const next = typeof v === 'function' ? (v as (p: T) => T)(prev) : v;
          if (!Object.is(prev, next)) {
            states[k] = next;
            stateDirty = true;
          }
        },
      ];
    },
    useRef<T>(init: T): { current: T } {
      return react.useState({ current: init })[0];
    },
    useId(): string {
      return react.useState(() => `:r${idSeq++}:`)[0];
    },
    useMemo<T>(factory: () => T, deps?: unknown[]): T {
      const k = mi++;
      if (!memos[k] || changed(memos[k]?.deps, deps)) memos[k] = { deps, value: factory() };
      return memos[k]!.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      return react.useMemo(() => fn, deps);
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]): void {
      const k = ei++;
      if (changed(effectDeps[k], deps)) {
        effectDeps[k] = deps;
        pending.push(() => {
          cleanups[k]?.();
          const cleanup = fn();
          cleanups[k] = typeof cleanup === 'function' ? cleanup : undefined;
        });
      }
    },
    createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): VNode {
      const nextProps: Record<string, unknown> = { ...(props ?? {}) };
      if (children.length === 1) nextProps.children = children[0];
      else if (children.length > 1) nextProps.children = children;
      return { type, props: nextProps };
    },
  };

  const jsx = (type: unknown, props?: Record<string, unknown>): VNode => ({ type, props });
  const cache = new Map<string, Record<string, unknown>>();
  const load = (file: string): Record<string, unknown> => {
    const cached = cache.get(file);
    if (cached) return cached;
    const code = ts.transpileModule(fs.readFileSync(path.join(SRC_DIR, file), 'utf8'), {
      fileName: file,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;
    const mod: Record<string, unknown> = {};
    cache.set(file, mod);
    const req = (id: string): unknown => {
      if (id === 'react') return { __esModule: true, default: react, ...react };
      if (id === 'react-dom') return { createPortal: (node: unknown) => node };
      if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
      if (id === 'lucide-react') return { X: 'X', FolderOpen: 'FolderOpen' };
      if (id === './components.js') return load('components.tsx');
      if (id === './overlays.js') return load('overlays.tsx');
      if (id === './InfoTooltip.js') return load('InfoTooltip.tsx');
      throw new Error(`unexpected require: ${id}`);
    };
    (new Function('exports', 'require', code) as (e: Record<string, unknown>, r: (id: string) => unknown) => void)(mod, req);
    return mod;
  };

  const components = load('components.tsx');
  const primitives = new Set<unknown>([
    components.Input,
    components.Textarea,
    components.Select,
    components.Button,
    components.PathPickerInput,
  ]);
  const expand = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(expand);
    if (!isVNode(node)) return node;
    if (primitives.has(node.type)) {
      return expand((node.type as (p: Record<string, unknown>) => unknown)(node.props ?? {}));
    }
    if (node.props && 'children' in node.props) {
      return { type: node.type, props: { ...node.props, children: expand(node.props.children) } };
    }
    return node;
  };

  const render = (fn: () => unknown): unknown => {
    let tree: unknown;
    for (let pass = 0; pass < 5; pass += 1) {
      si = 0;
      mi = 0;
      ei = 0;
      pending = [];
      stateDirty = false;
      tree = fn();
      for (const run of pending) run();
      if (!stateDirty) break;
    }
    return expand(tree);
  };

  const unmount = (): void => {
    for (let i = 0; i < cleanups.length; i += 1) {
      cleanups[i]?.();
      cleanups[i] = undefined;
    }
  };

  const { SchemaForm } = load('schemaForm.tsx') as { SchemaForm: SchemaFormFn };
  return { SchemaForm, render, unmount };
}

function createHarness(options: {
  fields: SettingsField[];
  values: Record<string, unknown>;
  savedValues?: Record<string, unknown>;
  errors?: Record<string, string>;
  onPickFolder?: (title?: string) => Promise<string | null>;
  onPickFile?: (title?: string) => Promise<string | null>;
}) {
  const rt = createRuntime();
  let values = { ...options.values };
  let savedValues = options.savedValues !== undefined ? { ...options.savedValues } : undefined;
  let errors = options.errors !== undefined ? { ...options.errors } : undefined;
  const changes: [string, unknown][] = [];

  const renderForm = (): VNode =>
    rt.render(() =>
      rt.SchemaForm({
        fields: options.fields,
        values,
        ...(savedValues !== undefined ? { savedValues } : {}),
        ...(errors !== undefined ? { errors } : {}),
        onPickFolder: options.onPickFolder,
        onPickFile: options.onPickFile,
        onChange: (key, value) => {
          changes.push([key, value]);
          values = { ...values, [key]: value };
        },
      }),
    ) as VNode;

  const findInput = (tree: VNode, index = 0): VNode => {
    const inputs = findNodes(tree, (n) => n.type === 'input');
    const node = inputs[index];
    if (!node) throw new Error(`Expected input at index ${index}, found ${inputs.length}`);
    return node;
  };

  const findButton = (tree: VNode, label: string): VNode | undefined =>
    findNodes(tree, (n) => n.type === 'button' && textOf(n) === label)[0];

  const typeValue = (tree: VNode, next: string, index = 0): void => {
    const onChange = findInput(tree, index).props?.onChange as (e: { target: { value: string } }) => void;
    onChange({ target: { value: next } });
  };

  const clickButton = (tree: VNode, label: string): void => {
    const btn = findButton(tree, label);
    if (!btn) throw new Error(`Expected button "${label}" to exist`);
    (btn.props?.onClick as () => void)();
  };

  const getPlaceholder = (tree: VNode, index = 0): string => String(findInput(tree, index).props?.placeholder ?? '');

  return {
    changes,
    renderForm,
    findInput,
    findButton,
    typeValue,
    clickButton,
    getPlaceholder,
    setValues: (next: Record<string, unknown>) => {
      values = { ...next };
    },
    setSavedValues: (next: Record<string, unknown> | undefined) => {
      savedValues = next !== undefined ? { ...next } : undefined;
    },
    setErrors: (next: Record<string, string> | undefined) => {
      errors = next !== undefined ? { ...next } : undefined;
    },
    getValues: () => ({ ...values }),
    unmount: rt.unmount,
  };
}

describe('SchemaForm secret clear/undo state machine (0018 Defect 2)', () => {
  it('exits pending-clear immediately when savedValues transitions to empty string or omitted key', () => {
    const fields: SettingsField[] = [
      { key: 'token', label: 'API 令牌', type: 'password', secret: true, placeholder: '输入新令牌' },
    ];

    for (const clearedSaved of [{ token: '' }, {}] as Record<string, unknown>[]) {
      const h = createHarness({
        fields,
        values: { token: REDACTED },
        savedValues: { token: REDACTED },
      });

      let tree = h.renderForm();
      expect(h.findInput(tree).props?.type).toBe('password');
      expect(h.findInput(tree).props?.value).toBe('');
      expect(h.getPlaceholder(tree)).toContain('已安全保存');
      expect(h.findButton(tree, '清除')).toBeDefined();
      expect(h.findButton(tree, '撤销清除')).toBeUndefined();

      h.clickButton(tree, '清除');
      expect(h.changes.at(-1)).toEqual(['token', '']);

      tree = h.renderForm();
      expect(h.getPlaceholder(tree)).toContain('已标记清除');
      expect(h.findButton(tree, '撤销清除')).toBeDefined();
      expect(h.findButton(tree, '清除')).toBeUndefined();

      // Simulate successful clear save with savedValues returning '' or omitting key.
      h.setSavedValues(clearedSaved);
      h.setValues({ token: '' });
      tree = h.renderForm();
      expect(h.findButton(tree, '撤销清除')).toBeUndefined();
      expect(h.findButton(tree, '清除')).toBeUndefined();
      expect(h.getPlaceholder(tree)).toBe('输入新令牌');
      expect(h.getPlaceholder(tree)).not.toContain('已安全保存');
      expect(h.getPlaceholder(tree)).not.toContain('已标记清除');
      expect(h.findInput(tree).props?.autoComplete).toBe('off');

      // Typing and backspacing on the now-unconfigured field must emit '' (never '__REDACTED__').
      h.typeValue(tree, 'fresh-key-123');
      tree = h.renderForm();
      h.typeValue(tree, '');
      expect(h.changes.slice(-2)).toEqual([
        ['token', 'fresh-key-123'],
        ['token', ''],
      ]);

      tree = h.renderForm();
      expect(h.getPlaceholder(tree)).toBe('输入新令牌');
      expect(h.findButton(tree, '清除')).toBeUndefined();
      expect(h.findButton(tree, '撤销清除')).toBeUndefined();
      h.unmount();
    }
  });

  it('retains pending-clear on save failure and supports undo back to __REDACTED__ even on fresh mount', () => {
    const fields: SettingsField[] = [
      { key: 'token', label: 'API 令牌', type: 'password', secret: true, placeholder: '输入新令牌' },
    ];

    const h = createHarness({
      fields,
      values: { token: REDACTED },
      savedValues: { token: REDACTED },
    });

    let tree = h.renderForm();
    h.clickButton(tree, '清除');
    expect(h.changes.at(-1)).toEqual(['token', '']);

    // Simulate failed save: savedValues remains '__REDACTED__', values remains ''.
    h.setErrors({ token: '保存失败，请重试' });
    tree = h.renderForm();
    expect(h.getPlaceholder(tree)).toContain('已标记清除');
    expect(h.findButton(tree, '撤销清除')).toBeDefined();
    expect(h.findButton(tree, '清除')).toBeUndefined();
    const alert = findNodes(tree, (n) => n.props?.role === 'alert')[0];
    expect(textOf(alert)).toBe('保存失败，请重试');
    expect(textOf(alert)).not.toContain(REDACTED);

    h.clickButton(tree, '撤销清除');
    expect(h.changes.at(-1)).toEqual(['token', REDACTED]);
    h.setErrors(undefined);
    tree = h.renderForm();
    expect(h.getPlaceholder(tree)).toContain('已安全保存');
    expect(h.findButton(tree, '清除')).toBeDefined();
    expect(h.findButton(tree, '撤销清除')).toBeUndefined();
    expect(h.findInput(tree).props?.value).toBe('');
    h.unmount();

    // Fresh mount with savedValues='__REDACTED__' and pending-clear draft values=''.
    const remount = createHarness({
      fields,
      values: { token: '' },
      savedValues: { token: REDACTED },
    });
    const remountTree = remount.renderForm();
    expect(remount.getPlaceholder(remountTree)).toContain('已标记清除');
    expect(remount.findButton(remountTree, '撤销清除')).toBeDefined();
    remount.clickButton(remountTree, '撤销清除');
    expect(remount.changes.at(-1)).toEqual(['token', REDACTED]);
    remount.unmount();
  });

  it('preserves stored secret on ordinary blank, allows typing during pending-clear, and handles first-time save', () => {
    const fields: SettingsField[] = [
      { key: 'token', label: 'API 令牌', type: 'password', secret: true, placeholder: '输入新令牌' },
    ];

    const h = createHarness({
      fields,
      values: { token: REDACTED },
      savedValues: { token: REDACTED },
    });

    // Replace stored secret then backspace to blank -> restores '__REDACTED__'.
    let tree = h.renderForm();
    h.typeValue(tree, 'abc');
    tree = h.renderForm();
    expect(h.findInput(tree).props?.value).toBe('abc');
    h.typeValue(tree, '');
    expect(h.changes.slice(-2)).toEqual([
      ['token', 'abc'],
      ['token', REDACTED],
    ]);
    tree = h.renderForm();
    expect(h.getPlaceholder(tree)).toContain('已安全保存');
    expect(h.findButton(tree, '清除')).toBeDefined();

    // Enter pending-clear, then type a replacement value cleanly.
    h.clickButton(tree, '清除');
    tree = h.renderForm();
    expect(h.findButton(tree, '撤销清除')).toBeDefined();
    h.typeValue(tree, 'xyz');
    expect(h.changes.at(-1)).toEqual(['token', 'xyz']);
    tree = h.renderForm();
    expect(h.findInput(tree).props?.value).toBe('xyz');
    expect(h.findButton(tree, '清除')).toBeUndefined();
    expect(h.findButton(tree, '撤销清除')).toBeUndefined();
    h.typeValue(tree, '');
    expect(h.changes.at(-1)).toEqual(['token', REDACTED]);
    h.unmount();

    // Unconfigured field: typing and backspacing emits '' (never '__REDACTED__'),
    // then first-time save transitions to stored state when savedValues becomes '__REDACTED__'.
    const fresh = createHarness({
      fields,
      values: {},
      savedValues: {},
    });
    let freshTree = fresh.renderForm();
    expect(fresh.getPlaceholder(freshTree)).toBe('输入新令牌');
    expect(fresh.findButton(freshTree, '清除')).toBeUndefined();
    expect(fresh.findButton(freshTree, '撤销清除')).toBeUndefined();

    fresh.typeValue(freshTree, 'new-fake-secret');
    freshTree = fresh.renderForm();
    fresh.typeValue(freshTree, '');
    expect(fresh.changes.slice(-2)).toEqual([
      ['token', 'new-fake-secret'],
      ['token', ''],
    ]);

    fresh.typeValue(freshTree, 'new-fake-secret');
    fresh.setSavedValues({ token: REDACTED });
    fresh.setValues({ token: REDACTED });
    freshTree = fresh.renderForm();
    expect(fresh.findInput(freshTree).props?.value).toBe('');
    expect(fresh.getPlaceholder(freshTree)).toContain('已安全保存');
    expect(fresh.findButton(freshTree, '清除')).toBeDefined();
    expect(fresh.findButton(freshTree, '撤销清除')).toBeUndefined();
    fresh.unmount();
  });

  it('keeps independent clear/undo state per secret field within the same form', () => {
    const fields: SettingsField[] = [
      { key: 'alpha', label: '主密钥', type: 'password', secret: true, placeholder: '输入主密钥' },
      { key: 'beta', label: '备密钥', type: 'password', secret: true, placeholder: '输入备密钥' },
    ];
    const h = createHarness({
      fields,
      values: { alpha: REDACTED, beta: REDACTED },
      savedValues: { alpha: REDACTED, beta: REDACTED },
    });

    let tree = h.renderForm();
    const clearBtns = findNodes(tree, (n) => n.type === 'button' && textOf(n) === '清除');
    expect(clearBtns).toHaveLength(2);
    (clearBtns[0]!.props?.onClick as () => void)();
    (clearBtns[1]!.props?.onClick as () => void)();

    // alpha clear succeeds, beta clear stays pending.
    h.setSavedValues({ alpha: '', beta: REDACTED });
    h.setValues({ alpha: '', beta: '' });
    tree = h.renderForm();
    expect(h.getPlaceholder(tree, 0)).toBe('输入主密钥');
    expect(h.getPlaceholder(tree, 1)).toContain('已标记清除');
    expect(findNodes(tree, (n) => n.type === 'button' && textOf(n) === '撤销清除')).toHaveLength(1);
    expect(findNodes(tree, (n) => n.type === 'button' && textOf(n) === '清除')).toHaveLength(0);
    h.unmount();
  });

  it.each(['textarea', 'text', 'path', 'folder'] as const)(
    'renders secret: true field of type "%s" as password input with full clear/undo/save lifecycle',
    (fieldType) => {
      const secretSample = 'fake-top-secret-42';
      const pickFolder = vi.fn(async () => '/fake/folder');
      const pickFile = vi.fn(async () => '/fake/file');
      const fields: SettingsField[] = [
        { key: 'cred', label: '敏感凭据', type: fieldType, secret: true, placeholder: '请输入凭据' },
      ];
      const h = createHarness({
        fields,
        values: { cred: REDACTED },
        savedValues: { cred: REDACTED },
        errors: { cred: '格式无效' },
        onPickFolder: pickFolder,
        onPickFile: pickFile,
      });

      let tree = h.renderForm();
      expect(findNodes(tree, (n) => n.type === 'textarea')).toHaveLength(0);
      expect(findNodes(tree, (n) => n.type === 'input')).toHaveLength(1);
      const input = h.findInput(tree);
      expect(input.props?.type).toBe('password');
      expect(h.findButton(tree, '浏览')).toBeUndefined();
      expect(pickFolder).not.toHaveBeenCalled();
      expect(pickFile).not.toHaveBeenCalled();
      expect(input.props?.value).toBe('');
      expect(String(input.props?.value ?? '')).not.toContain(REDACTED);
      expect(h.getPlaceholder(tree)).toContain('已安全保存');

      const labelText = textOf(findNodes(tree, (n) => n.type === 'label')[0]);
      const alertText = textOf(findNodes(tree, (n) => n.props?.role === 'alert')[0]);
      expect(labelText).not.toContain(REDACTED);
      expect(alertText).not.toContain(REDACTED);

      // Clear -> failed save keeps pending clear -> undo restores stored state.
      h.clickButton(tree, '清除');
      expect(h.changes.at(-1)).toEqual(['cred', '']);
      tree = h.renderForm();
      expect(h.getPlaceholder(tree)).toContain('已标记清除');
      expect(h.findButton(tree, '撤销清除')).toBeDefined();

      h.clickButton(tree, '撤销清除');
      expect(h.changes.at(-1)).toEqual(['cred', REDACTED]);
      tree = h.renderForm();
      expect(h.getPlaceholder(tree)).toContain('已安全保存');

      // Type replacement -> alerts/labels never leak secret value -> backspace preserves stored secret.
      h.typeValue(tree, secretSample);
      tree = h.renderForm();
      expect(textOf(findNodes(tree, (n) => n.type === 'label')[0])).not.toContain(secretSample);
      expect(textOf(findNodes(tree, (n) => n.props?.role === 'alert')[0])).not.toContain(secretSample);
      h.typeValue(tree, '');
      expect(h.changes.at(-1)).toEqual(['cred', REDACTED]);

      // Clear -> save succeeds -> reverts to unconfigured password input.
      tree = h.renderForm();
      h.clickButton(tree, '清除');
      h.setSavedValues({ cred: '' });
      h.setValues({ cred: '' });
      tree = h.renderForm();
      expect(h.findInput(tree).props?.type).toBe('password');
      expect(h.getPlaceholder(tree)).toBe('请输入凭据');
      expect(h.findButton(tree, '撤销清除')).toBeUndefined();
      expect(h.findButton(tree, '清除')).toBeUndefined();
      expect(h.findInput(tree).props?.autoComplete).toBe('off');
      h.unmount();
    },
  );

  it('preserves standalone backward compatibility when savedValues is omitted and leaves non-secret fields intact', () => {
    const fields: SettingsField[] = [
      { key: 'pw', label: '访问口令', type: 'password', placeholder: '输入口令' },
      { key: 'note', label: '备注', type: 'textarea', placeholder: '输入备注' },
      { key: 'name', label: '名称', type: 'text', placeholder: '输入名称' },
      { key: 'dir', label: '目录', type: 'folder', placeholder: '选择目录' },
    ];
    const h = createHarness({
      fields,
      values: { pw: REDACTED, note: 'hello', name: 'demo', dir: '/tmp/demo' },
      onPickFolder: async () => '/tmp/picked',
    });

    let tree = h.renderForm();
    const pwInput = h.findInput(tree, 0);
    expect(pwInput.props?.type).toBe('password');
    expect(pwInput.props?.value).toBe('');
    expect(h.getPlaceholder(tree, 0)).toContain('已安全保存');

    // Non-secret fields remain standard controls.
    expect(findNodes(tree, (n) => n.type === 'textarea')).toHaveLength(1);
    expect(h.findInput(tree, 1).props?.type).toBe('text');
    expect(h.findButton(tree, '浏览')).toBeDefined();

    h.typeValue(tree, 'abc', 0);
    tree = h.renderForm();
    h.typeValue(tree, '', 0);
    expect(h.changes.slice(-2)).toEqual([
      ['pw', 'abc'],
      ['pw', REDACTED],
    ]);

    tree = h.renderForm();
    h.clickButton(tree, '清除');
    expect(h.changes.at(-1)).toEqual(['pw', '']);
    tree = h.renderForm();
    expect(h.getPlaceholder(tree, 0)).toContain('已标记清除');
    expect(h.findButton(tree, '撤销清除')).toBeDefined();

    h.clickButton(tree, '撤销清除');
    expect(h.changes.at(-1)).toEqual(['pw', REDACTED]);
    tree = h.renderForm();
    expect(h.getPlaceholder(tree, 0)).toContain('已安全保存');
    expect(h.findButton(tree, '清除')).toBeDefined();
    expect(h.findInput(tree, 0).props?.autoComplete).toBe('off');
    h.unmount();
  });
});
