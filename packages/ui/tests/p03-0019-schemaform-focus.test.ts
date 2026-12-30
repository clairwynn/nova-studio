import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import type { SettingsField } from '@stelaxis/plugin-sdk';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const REDACTED = '__REDACTED__';
const FRAGMENT = Symbol.for('stelaxis.test.fragment');

interface VNode {
  type: unknown;
  props: Record<string, unknown>;
  key: unknown;
}

type ChildValue = VNode | string | number | boolean | null | undefined | ChildValue[];

interface HostNode {
  id: number;
  tag: string;
  props: Record<string, unknown>;
  mounted: boolean;
  children: (HostNode | TextNode)[];
  focus: () => void;
  blur: () => void;
}

interface TextNode {
  id: number;
  text: string;
  mounted: boolean;
}

interface HookBucket {
  states: unknown[];
  memos: { deps: unknown[] | undefined; value: unknown }[];
  effectDeps: (unknown[] | undefined)[];
  cleanups: ((() => void) | undefined)[];
  idSeq: number;
}

interface Fiber {
  id: number;
  kind: 'element' | 'text';
  type: unknown;
  key: unknown;
  props: Record<string, unknown>;
  host: HostNode | TextNode | null;
  hooks: HookBucket | null;
  rendered: Fiber | null;
  children: (Fiber | null)[];
  text: string;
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

interface FieldSnapshot {
  fieldKey: string;
  slotType: unknown;
  slotKey: unknown;
  slotChildCount: number;
  slotEl: VNode | null;
  slotFiber: Fiber | null;
  inputComponentPath: string;
  hostInputPath: string;
  inputFiberId: number;
  hostInputId: number;
  hostInput: HostNode;
  inputProps: Record<string, unknown>;
  inputVNode: VNode;
  slotSiblings: (Fiber | null)[];
  slotWrapperClassName: string;
  renderedSiblingFibers: Fiber[];
}

const isVNode = (v: unknown): v is VNode =>
  typeof v === 'object' && v !== null && 'type' in v && 'props' in v;

const asChildArray = (value: unknown): unknown[] => {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
};

const isFunctionComponent = (type: unknown): type is (props: Record<string, unknown>) => unknown =>
  typeof type === 'function';

const createBucket = (): HookBucket => ({
  states: [],
  memos: [],
  effectDeps: [],
  cleanups: [],
  idSeq: 0,
});

const depsChanged = (a: unknown[] | undefined, b: unknown[] | undefined): boolean =>
  !a || !b || a.length !== b.length || b.some((v, i) => !Object.is(v, a[i]));

function formatType(type: unknown, typeNames: Map<unknown, string>): string {
  if (typeof type === 'string') return type;
  if (type === FRAGMENT) return 'Fragment';
  const known = typeNames.get(type);
  if (known) return known;
  if (typeof type === 'function') return type.name || 'AnonymousComponent';
  return String(type);
}

function formatSegment(fiber: Fiber, index: number | null, typeNames: Map<unknown, string>): string {
  const idx = index === null ? '' : `[${index}]`;
  const key = fiber.key !== undefined ? `[key=${String(fiber.key)}]` : '';
  return `${idx}${formatType(fiber.type, typeNames)}${key}`;
}

function textOfHost(node: Fiber | null): string {
  if (!node) return '';
  if (node.kind === 'text') return node.text;
  if (node.rendered) return textOfHost(node.rendered);
  return node.children.map(textOfHost).join('');
}

function collectFibers(root: Fiber | null, pred: (fiber: Fiber) => boolean, out: Fiber[] = []): Fiber[] {
  if (!root) return out;
  if (pred(root)) out.push(root);
  if (root.rendered) collectFibers(root.rendered, pred, out);
  for (const child of root.children) collectFibers(child, pred, out);
  return out;
}

function collectHostNodes(root: Fiber | null, out: (HostNode | TextNode)[] = []): (HostNode | TextNode)[] {
  if (!root) return out;
  if (root.host) {
    out.push(root.host);
    return out;
  }
  if (root.rendered) collectHostNodes(root.rendered, out);
  for (const child of root.children) collectHostNodes(child, out);
  return out;
}

function createRuntime() {
  let nextFiberId = 1;
  let nextHostId = 1;
  let activeElement: HostNode | null = null;
  let currentBucket: HookBucket | null = null;
  let si = 0;
  let mi = 0;
  let ei = 0;
  let stateDirty = false;
  let pendingEffects: (() => void)[] = [];
  let rootFiber: Fiber | null = null;

  const componentMounts = new Map<unknown, number>();
  const componentUnmounts = new Map<unknown, number>();
  const hostMounts = new Map<string, number>();
  const hostUnmounts = new Map<string, number>();

  const bump = <K>(map: Map<K, number>, key: K): void => {
    map.set(key, (map.get(key) ?? 0) + 1);
  };

  const requireBucket = (): HookBucket => {
    if (!currentBucket) throw new Error('Hook invoked outside component render');
    return currentBucket;
  };

  const react = {
    Fragment: FRAGMENT,
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const bucket = requireBucket();
      const k = si++;
      if (!(k in bucket.states)) {
        bucket.states[k] = typeof init === 'function' ? (init as () => T)() : init;
      }
      return [
        bucket.states[k] as T,
        (v) => {
          const prev = bucket.states[k] as T;
          const next = typeof v === 'function' ? (v as (p: T) => T)(prev) : v;
          if (!Object.is(prev, next)) {
            bucket.states[k] = next;
            stateDirty = true;
          }
        },
      ];
    },
    useRef<T>(init: T): { current: T } {
      return react.useState({ current: init })[0];
    },
    useId(): string {
      const bucket = requireBucket();
      return react.useState(() => `:r${bucket.idSeq++}:`)[0];
    },
    useMemo<T>(factory: () => T, deps?: unknown[]): T {
      const bucket = requireBucket();
      const k = mi++;
      if (!bucket.memos[k] || depsChanged(bucket.memos[k]?.deps, deps)) {
        bucket.memos[k] = { deps, value: factory() };
      }
      return bucket.memos[k]!.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      return react.useMemo(() => fn, deps);
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]): void {
      const bucket = requireBucket();
      const k = ei++;
      if (depsChanged(bucket.effectDeps[k], deps)) {
        bucket.effectDeps[k] = deps;
        pendingEffects.push(() => {
          bucket.cleanups[k]?.();
          const cleanup = fn();
          bucket.cleanups[k] = typeof cleanup === 'function' ? cleanup : undefined;
        });
      }
    },
    createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): VNode {
      const nextProps: Record<string, unknown> = { ...(props ?? {}) };
      const key = nextProps.key;
      if ('key' in nextProps) delete nextProps.key;
      if (children.length === 1) nextProps.children = children[0];
      else if (children.length > 1) nextProps.children = children;
      return { type, props: nextProps, key };
    },
  };

  const jsx = (type: unknown, props?: Record<string, unknown>, key?: unknown): VNode => ({
    type,
    props: props ?? {},
    key,
  });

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
      if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: FRAGMENT };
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
  const infoTooltipMod = load('InfoTooltip.tsx');
  const schemaFormMod = load('schemaForm.tsx');
  const SchemaForm = schemaFormMod.SchemaForm as SchemaFormFn;

  const typeNames = new Map<unknown, string>([
    [SchemaForm, 'SchemaForm'],
    [components.Input, 'Input'],
    [components.Textarea, 'Textarea'],
    [components.Select, 'Select'],
    [components.Button, 'Button'],
    [components.Switch, 'Switch'],
    [components.PathPickerInput, 'PathPickerInput'],
    [infoTooltipMod.InfoTooltip, 'InfoTooltip'],
  ]);

  const unmountFiber = (fiber: Fiber | null): void => {
    if (!fiber) return;
    if (fiber.rendered) unmountFiber(fiber.rendered);
    for (const child of fiber.children) unmountFiber(child);
    if (fiber.hooks) {
      for (let i = 0; i < fiber.hooks.cleanups.length; i += 1) {
        fiber.hooks.cleanups[i]?.();
        fiber.hooks.cleanups[i] = undefined;
      }
    }
    if (fiber.kind === 'element') {
      if (typeof fiber.type === 'string') {
        bump(hostUnmounts, fiber.type);
      } else if (isFunctionComponent(fiber.type)) {
        bump(componentUnmounts, fiber.type);
      }
    }
    if (fiber.host) {
      fiber.host.mounted = false;
      if (activeElement === fiber.host) activeElement = null;
    }
  };

  const reconcileChildren = (oldChildren: (Fiber | null)[], rawChildren: unknown): (Fiber | null)[] => {
    const nextList = asChildArray(rawChildren);
    const hasKeys = nextList.some((c) => isVNode(c) && c.key !== undefined);

    if (!hasKeys) {
      const len = Math.max(oldChildren.length, nextList.length);
      const nextFibers: (Fiber | null)[] = [];
      for (let i = 0; i < len; i += 1) {
        const oldChild = oldChildren[i] ?? null;
        if (i < nextList.length) {
          nextFibers.push(reconcileNode(oldChild, nextList[i]));
        } else {
          unmountFiber(oldChild);
        }
      }
      return nextFibers;
    }

    const oldByKey = new Map<unknown, Fiber>();
    const oldUnkeyed: (Fiber | null)[] = [];
    for (const oldChild of oldChildren) {
      if (oldChild && oldChild.kind === 'element' && oldChild.key !== undefined) {
        oldByKey.set(oldChild.key, oldChild);
      } else {
        oldUnkeyed.push(oldChild);
      }
    }
    const usedOld = new Set<Fiber>();
    let unkeyedCursor = 0;
    const nextFibers: (Fiber | null)[] = nextList.map((raw) => {
      if (isVNode(raw) && raw.key !== undefined) {
        const match = oldByKey.get(raw.key) ?? null;
        if (match) usedOld.add(match);
        return reconcileNode(match, raw);
      }
      const match = oldUnkeyed[unkeyedCursor++] ?? null;
      if (match) usedOld.add(match);
      return reconcileNode(match, raw);
    });
    for (const oldChild of oldChildren) {
      if (oldChild && !usedOld.has(oldChild)) unmountFiber(oldChild);
    }
    return nextFibers;
  };

  const reconcileNode = (oldFiber: Fiber | null, nextNode: unknown): Fiber | null => {
    if (nextNode === null || nextNode === undefined || typeof nextNode === 'boolean') {
      unmountFiber(oldFiber);
      return null;
    }

    if (typeof nextNode === 'string' || typeof nextNode === 'number') {
      const text = String(nextNode);
      if (oldFiber && oldFiber.kind === 'text') {
        oldFiber.text = text;
        if (oldFiber.host && 'text' in oldFiber.host) oldFiber.host.text = text;
        return oldFiber;
      }
      unmountFiber(oldFiber);
      const textHost: TextNode = { id: nextHostId++, text, mounted: true };
      return {
        id: nextFiberId++,
        kind: 'text',
        type: '#text',
        key: undefined,
        props: {},
        host: textHost,
        hooks: null,
        rendered: null,
        children: [],
        text,
      };
    }

    if (Array.isArray(nextNode)) {
      return reconcileNode(oldFiber, { type: FRAGMENT, props: { children: nextNode }, key: undefined });
    }

    if (!isVNode(nextNode)) {
      throw new Error(`Unsupported render node: ${String(nextNode)}`);
    }

    const canReuse =
      oldFiber !== null &&
      oldFiber.kind === 'element' &&
      oldFiber.type === nextNode.type &&
      Object.is(oldFiber.key, nextNode.key);

    if (!canReuse) unmountFiber(oldFiber);

    let fiber: Fiber;
    if (canReuse && oldFiber) {
      fiber = oldFiber;
      fiber.props = nextNode.props;
    } else {
      let host: HostNode | null = null;
      if (typeof nextNode.type === 'string') {
        const tag = nextNode.type;
        const created: HostNode = {
          id: nextHostId++,
          tag,
          props: nextNode.props,
          mounted: true,
          children: [],
          focus: () => {
            if (created.mounted) activeElement = created;
          },
          blur: () => {
            if (activeElement === created) activeElement = null;
          },
        };
        host = created;
        bump(hostMounts, tag);
      } else if (isFunctionComponent(nextNode.type)) {
        bump(componentMounts, nextNode.type);
      }
      fiber = {
        id: nextFiberId++,
        kind: 'element',
        type: nextNode.type,
        key: nextNode.key,
        props: nextNode.props,
        host,
        hooks: isFunctionComponent(nextNode.type) ? createBucket() : null,
        rendered: null,
        children: [],
        text: '',
      };
    }

    if (typeof nextNode.type === 'string') {
      if (fiber.host && 'props' in fiber.host) fiber.host.props = nextNode.props;
      fiber.children = reconcileChildren(fiber.children, nextNode.props.children);
      if (fiber.host && 'children' in fiber.host) {
        fiber.host.children = fiber.children.flatMap((c) => collectHostNodes(c));
      }
    } else if (nextNode.type === FRAGMENT) {
      fiber.children = reconcileChildren(fiber.children, nextNode.props.children);
    } else if (isFunctionComponent(nextNode.type)) {
      const prevBucket = currentBucket;
      const prevSi = si;
      const prevMi = mi;
      const prevEi = ei;
      currentBucket = fiber.hooks;
      si = 0;
      mi = 0;
      ei = 0;
      try {
        const output = nextNode.type(nextNode.props);
        fiber.rendered = reconcileNode(fiber.rendered, output);
      } finally {
        currentBucket = prevBucket;
        si = prevSi;
        mi = prevMi;
        ei = prevEi;
      }
    } else {
      throw new Error(`Unsupported VNode type: ${String(nextNode.type)}`);
    }

    return fiber;
  };

  const render = (element: VNode): Fiber => {
    for (let pass = 0; pass < 5; pass += 1) {
      pendingEffects = [];
      stateDirty = false;
      rootFiber = reconcileNode(rootFiber, element);
      for (const run of pendingEffects) run();
      if (!stateDirty) break;
    }
    if (!rootFiber) throw new Error('Expected root fiber after render');
    return rootFiber;
  };

  const unmount = (): void => {
    unmountFiber(rootFiber);
    rootFiber = null;
    activeElement = null;
  };

  return {
    SchemaForm,
    components,
    typeNames,
    render,
    unmount,
    jsx,
    getActiveElement: () => activeElement,
    getComponentCounts: (type: unknown) => ({
      mounts: componentMounts.get(type) ?? 0,
      unmounts: componentUnmounts.get(type) ?? 0,
    }),
    getHostCounts: (tag: string) => ({
      mounts: hostMounts.get(tag) ?? 0,
      unmounts: hostUnmounts.get(tag) ?? 0,
    }),
  };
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
  let rootFiber: Fiber | null = null;

  const renderForm = (): Fiber => {
    const props: Parameters<SchemaFormFn>[0] = {
      fields: options.fields,
      values,
      onPickFolder: options.onPickFolder,
      onPickFile: options.onPickFile,
      onChange: (key, value) => {
        changes.push([key, value]);
        values = { ...values, [key]: value };
      },
    };
    if (savedValues !== undefined) props.savedValues = savedValues;
    if (errors !== undefined) props.errors = errors;
    rootFiber = rt.render(rt.jsx(rt.SchemaForm, props));
    return rootFiber;
  };

  const getFieldFiber = (fiber: Fiber, fieldKey: string): Fiber => {
    const formRoot = fiber.rendered;
    if (!formRoot) throw new Error('SchemaForm rendered null');
    const fieldFiber = formRoot.children.find((c): c is Fiber => c !== null && c.key === fieldKey);
    if (!fieldFiber) throw new Error(`Expected field wrapper for key "${fieldKey}"`);
    return fieldFiber;
  };

  const findInputPath = (
    fiber: Fiber | null,
    targetPred: (f: Fiber) => boolean,
    segments: string[],
  ): { fiber: Fiber; path: string } | null => {
    if (!fiber) return null;
    if (targetPred(fiber)) return { fiber, path: segments.join(' > ') };
    if (fiber.rendered) {
      const hit = findInputPath(fiber.rendered, targetPred, [...segments, formatSegment(fiber.rendered, null, rt.typeNames)]);
      if (hit) return hit;
    }
    for (let i = 0; i < fiber.children.length; i += 1) {
      const child = fiber.children[i];
      if (!child) continue;
      const hit = findInputPath(child, targetPred, [...segments, formatSegment(child, i, rt.typeNames)]);
      if (hit) return hit;
    }
    return null;
  };

  const inspectField = (fiber: Fiber, fieldKey: string): FieldSnapshot => {
    const fieldFiber = getFieldFiber(fiber, fieldKey);
    const slotFiber = fieldFiber.children[1] ?? null;
    const rawSlotEl = slotFiber
      ? { type: slotFiber.type, props: slotFiber.props, key: slotFiber.key }
      : null;
    const baseSegments = [
      formatSegment(fiber, null, rt.typeNames),
      formatSegment(fiber.rendered!, null, rt.typeNames),
      formatSegment(fieldFiber, null, rt.typeNames),
    ];
    const slotSegments = slotFiber
      ? [...baseSegments, formatSegment(slotFiber, 1, rt.typeNames)]
      : baseSegments;

    const inputMatch = findInputPath(
      slotFiber,
      (f) => f.type === rt.components.Input,
      slotSegments,
    );
    if (!inputMatch) {
      throw new Error(`Expected <Input> inside field "${fieldKey}" control slot (slotType=${formatType(slotFiber?.type, rt.typeNames)})`);
    }
    const hostMatch = findInputPath(
      inputMatch.fiber,
      (f) => f.type === 'input' && f.host !== null && 'tag' in f.host,
      inputMatch.path.split(' > '),
    );
    if (!hostMatch || !hostMatch.fiber.host || !('tag' in hostMatch.fiber.host)) {
      throw new Error(`Expected host <input> inside <Input> for field "${fieldKey}"`);
    }
    const slotSiblings = slotFiber && slotFiber.type === 'div' ? slotFiber.children.slice(1) : [];
    const renderedSiblingFibers = slotSiblings.filter((c): c is Fiber => c !== null);

    return {
      fieldKey,
      slotType: slotFiber?.type,
      slotKey: slotFiber?.key,
      slotChildCount: slotFiber ? slotFiber.children.length : 0,
      slotEl: rawSlotEl,
      slotFiber,
      inputComponentPath: inputMatch.path,
      hostInputPath: hostMatch.path,
      inputFiberId: inputMatch.fiber.id,
      hostInputId: hostMatch.fiber.host.id,
      hostInput: hostMatch.fiber.host,
      inputProps: hostMatch.fiber.props,
      inputVNode: { type: inputMatch.fiber.type, props: inputMatch.fiber.props, key: inputMatch.fiber.key },
      slotSiblings,
      slotWrapperClassName: typeof slotFiber?.props.className === 'string' ? slotFiber.props.className : '',
      renderedSiblingFibers,
    };
  };

  const findButtonInField = (fiber: Fiber, fieldKey: string, label: string): Fiber | undefined => {
    const fieldFiber = getFieldFiber(fiber, fieldKey);
    return collectFibers(fieldFiber, (f) => f.type === 'button' && textOfHost(f) === label)[0];
  };

  const findLabelText = (fiber: Fiber, fieldKey: string): string => {
    const fieldFiber = getFieldFiber(fiber, fieldKey);
    const label = collectFibers(fieldFiber, (f) => f.type === 'label')[0];
    return textOfHost(label ?? null);
  };

  const focusFieldInput = (fiber: Fiber, fieldKey: string): HostNode => {
    const snap = inspectField(fiber, fieldKey);
    snap.hostInput.focus();
    return snap.hostInput;
  };

  const typeField = (fiber: Fiber, fieldKey: string, nextValue: string): void => {
    const snap = inspectField(fiber, fieldKey);
    const onChange = snap.inputProps.onChange as (e: { target: { value: string } }) => void;
    onChange({ target: { value: nextValue } });
  };

  const clickFieldButton = (fiber: Fiber, fieldKey: string, label: string): void => {
    const btn = findButtonInField(fiber, fieldKey, label);
    if (!btn) throw new Error(`Expected button "${label}" in field "${fieldKey}"`);
    (btn.props.onClick as () => void)();
  };

  const assertSameInputIdentity = (
    baseline: FieldSnapshot,
    current: FieldSnapshot,
    stepLabel: string,
    options?: { expectFocused?: boolean },
  ): void => {
    expect(current.slotType, `${stepLabel}: control slot element type`).toBe(baseline.slotType);
    expect(current.slotKey, `${stepLabel}: control slot key`).toBe(baseline.slotKey);
    expect(current.inputComponentPath, `${stepLabel}: <Input> VNode tree path`).toBe(baseline.inputComponentPath);
    expect(current.hostInputPath, `${stepLabel}: host <input> VNode tree path`).toBe(baseline.hostInputPath);
    expect(current.inputFiberId, `${stepLabel}: <Input> fiber instance identity`).toBe(baseline.inputFiberId);
    expect(current.hostInputId, `${stepLabel}: host <input> instance identity`).toBe(baseline.hostInputId);
    expect(current.hostInput, `${stepLabel}: host <input> object identity`).toBe(baseline.hostInput);
    if (options?.expectFocused) {
      expect(rt.getActiveElement(), `${stepLabel}: activeElement remains on focused <input>`).toBe(baseline.hostInput);
    }
  };

  return {
    rt,
    changes,
    renderForm,
    getFieldFiber,
    inspectField,
    findButtonInField,
    findLabelText,
    focusFieldInput,
    typeField,
    clickFieldButton,
    assertSameInputIdentity,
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

describe('SchemaForm secret wrapper stability & focus preservation (0019 Defect 2)', () => {
  it('keeps stored-secret control slot, <Input> path, fiber identity, and focus intact across every transition', () => {
    const fields: SettingsField[] = [
      { key: 'pass', label: '访问密钥', type: 'password', secret: true, placeholder: '输入新密钥' },
    ];
    const h = createHarness({
      fields,
      values: { pass: REDACTED },
      savedValues: { pass: REDACTED },
    });

    // Stored secret baseline: child[1] is 'div', its child[0] is <Input>, child[1] is Button('清除').
    let tree = h.renderForm();
    const base = h.inspectField(tree, 'pass');
    expect(base.slotType).toBe('div');
    expect(base.inputProps.type).toBe('password');
    expect(base.inputProps.value).toBe('');
    expect(String(base.inputProps.placeholder ?? '')).toContain('已安全保存');
    expect(base.renderedSiblingFibers).toHaveLength(1);
    expect(textOfHost(base.renderedSiblingFibers[0]!)).toBe('清除');
    expect(h.findButtonInField(tree, 'pass', '清除')).toBeDefined();
    expect(h.findButtonInField(tree, 'pass', '撤销清除')).toBeUndefined();

    const inputMountsBefore = h.rt.getComponentCounts(h.rt.components.Input);
    const hostMountsBefore = h.rt.getHostCounts('input');
    const focused = h.focusFieldInput(tree, 'pass');
    expect(h.rt.getActiveElement()).toBe(focused);

    // 1st keystroke 'a': must NEVER flip control slot from 'div' to bare <Input>.
    h.typeField(tree, 'pass', 'a');
    expect(h.changes.at(-1)).toEqual(['pass', 'a']);
    tree = h.renderForm();
    const afterFirst = h.inspectField(tree, 'pass');
    h.assertSameInputIdentity(base, afterFirst, 'after typing 1st char "a"', { expectFocused: true });
    expect(afterFirst.inputProps.value).toBe('a');
    expect(h.findButtonInField(tree, 'pass', '清除')).toBeUndefined();
    expect(h.findButtonInField(tree, 'pass', '撤销清除')).toBeUndefined();
    expect(h.rt.getComponentCounts(h.rt.components.Input)).toEqual(inputMountsBefore);
    expect(h.rt.getHostCounts('input')).toEqual(hostMountsBefore);

    // Continuous character-by-character typing: 'a' -> 'ab' -> 'abc' -> 'abcd'.
    for (const next of ['ab', 'abc', 'abcd']) {
      h.typeField(tree, 'pass', next);
      expect(h.changes.at(-1)).toEqual(['pass', next]);
      tree = h.renderForm();
      const snap = h.inspectField(tree, 'pass');
      h.assertSameInputIdentity(base, snap, `typing "${next}"`, { expectFocused: true });
      expect(snap.inputProps.value).toBe(next);
    }

    // Delete all back to '' -> emits '__REDACTED__' and restores Button('清除') without remounting <Input>.
    h.typeField(tree, 'pass', '');
    expect(h.changes.at(-1)).toEqual(['pass', REDACTED]);
    tree = h.renderForm();
    const afterDelete = h.inspectField(tree, 'pass');
    h.assertSameInputIdentity(base, afterDelete, 'after deleting back to empty', { expectFocused: true });
    expect(afterDelete.inputProps.value).toBe('');
    expect(String(afterDelete.inputProps.placeholder ?? '')).toContain('已安全保存');
    expect(afterDelete.renderedSiblingFibers).toHaveLength(1);
    expect(textOfHost(afterDelete.renderedSiblingFibers[0]!)).toBe('清除');

    // Continue typing 'x', paste 'pasted-secret', and enter IME text '密钥值'.
    for (const [label, next] of [
      ['continue typing "x"', 'x'],
      ['paste "pasted-secret"', 'pasted-secret'],
      ['IME text "密钥值"', '密钥值'],
    ] as const) {
      h.typeField(tree, 'pass', next);
      expect(h.changes.at(-1)).toEqual(['pass', next]);
      tree = h.renderForm();
      const snap = h.inspectField(tree, 'pass');
      h.assertSameInputIdentity(base, snap, label, { expectFocused: true });
      expect(snap.inputProps.value).toBe(next);
    }

    // Delete back to '' -> single-click '清除' -> single-click '撤销清除' -> single-click '清除'.
    h.typeField(tree, 'pass', '');
    expect(h.changes.at(-1)).toEqual(['pass', REDACTED]);
    tree = h.renderForm();
    h.clickFieldButton(tree, 'pass', '清除');
    expect(h.changes.at(-1)).toEqual(['pass', '']);
    tree = h.renderForm();
    const pendingSnap = h.inspectField(tree, 'pass');
    h.assertSameInputIdentity(base, pendingSnap, 'after clicking "清除"');
    expect(String(pendingSnap.inputProps.placeholder ?? '')).toContain('已标记清除');
    expect(pendingSnap.renderedSiblingFibers).toHaveLength(1);
    expect(textOfHost(pendingSnap.renderedSiblingFibers[0]!)).toBe('撤销清除');

    h.clickFieldButton(tree, 'pass', '撤销清除');
    expect(h.changes.at(-1)).toEqual(['pass', REDACTED]);
    tree = h.renderForm();
    const undoneSnap = h.inspectField(tree, 'pass');
    h.assertSameInputIdentity(base, undoneSnap, 'after clicking "撤销清除"');
    expect(textOfHost(undoneSnap.renderedSiblingFibers[0]!)).toBe('清除');

    h.clickFieldButton(tree, 'pass', '清除');
    expect(h.changes.at(-1)).toEqual(['pass', '']);
    tree = h.renderForm();
    h.focusFieldInput(tree, 'pass');

    // Type 'new' during pending clear.
    h.typeField(tree, 'pass', 'new');
    expect(h.changes.at(-1)).toEqual(['pass', 'new']);
    tree = h.renderForm();
    const duringPendingSnap = h.inspectField(tree, 'pass');
    h.assertSameInputIdentity(base, duringPendingSnap, 'typing "new" during pending clear', { expectFocused: true });
    expect(duringPendingSnap.inputProps.value).toBe('new');
    expect(h.findButtonInField(tree, 'pass', '清除')).toBeUndefined();
    expect(h.findButtonInField(tree, 'pass', '撤销清除')).toBeUndefined();

    // Clear saved (savedValues: { pass: '' }, values: { pass: '' }) keeps exact same wrapper & <Input>.
    h.setSavedValues({ pass: '' });
    h.setValues({ pass: '' });
    tree = h.renderForm();
    const clearedSavedSnap = h.inspectField(tree, 'pass');
    h.assertSameInputIdentity(base, clearedSavedSnap, 'after savedValues becomes empty', { expectFocused: true });
    expect(clearedSavedSnap.inputProps.placeholder).toBe('输入新密钥');
    expect(clearedSavedSnap.inputProps.autoComplete).toBe('off');
    expect(h.findButtonInField(tree, 'pass', '清除')).toBeUndefined();
    expect(h.findButtonInField(tree, 'pass', '撤销清除')).toBeUndefined();

    // Typing & deleting on the now-unconfigured field emits '' (never '__REDACTED__') without remount.
    h.typeField(tree, 'pass', 'after-clear');
    tree = h.renderForm();
    h.assertSameInputIdentity(base, h.inspectField(tree, 'pass'), 'typing after saved clear', { expectFocused: true });
    h.typeField(tree, 'pass', '');
    expect(h.changes.slice(-2)).toEqual([
      ['pass', 'after-clear'],
      ['pass', ''],
    ]);
    tree = h.renderForm();
    h.assertSameInputIdentity(base, h.inspectField(tree, 'pass'), 'clearing draft after saved clear', { expectFocused: true });

    // Saving a brand-new secret later also keeps the exact same wrapper & <Input>.
    h.setSavedValues({ pass: REDACTED });
    h.setValues({ pass: REDACTED });
    tree = h.renderForm();
    h.assertSameInputIdentity(base, h.inspectField(tree, 'pass'), 'after re-saving a new secret', { expectFocused: true });
    expect(h.findButtonInField(tree, 'pass', '清除')).toBeDefined();

    // Zero <Input> or host <input> unmounts throughout the entire lifecycle.
    expect(h.rt.getComponentCounts(h.rt.components.Input)).toEqual(inputMountsBefore);
    expect(h.rt.getHostCounts('input')).toEqual(hostMountsBefore);
    h.unmount();
  });

  it.each(['textarea', 'text', 'path', 'folder'] as const)(
    'keeps secret: true field of type "%s" wrapper and <Input> intact across all transitions',
    (fieldType) => {
      const pickFolder = vi.fn(async () => '/fake/folder');
      const pickFile = vi.fn(async () => '/fake/file');
      const fields: SettingsField[] = [
        { key: 'cred', label: '凭据', type: fieldType, secret: true, placeholder: '输入凭据' },
      ];
      const h = createHarness({
        fields,
        values: { cred: REDACTED },
        savedValues: { cred: REDACTED },
        onPickFolder: pickFolder,
        onPickFile: pickFile,
      });

      let tree = h.renderForm();
      const base = h.inspectField(tree, 'cred');
      expect(base.slotType).toBe('div');
      expect(base.inputProps.type).toBe('password');
      expect(collectFibers(tree, (f) => f.type === 'textarea')).toHaveLength(0);
      expect(h.findButtonInField(tree, 'cred', '浏览')).toBeUndefined();
      expect(pickFolder).not.toHaveBeenCalled();
      expect(pickFile).not.toHaveBeenCalled();

      const inputCounts = h.rt.getComponentCounts(h.rt.components.Input);
      const hostCounts = h.rt.getHostCounts('input');
      h.focusFieldInput(tree, 'cred');

      for (const next of ['a', 'ab', 'fake-pasted-secret', '密钥词']) {
        h.typeField(tree, 'cred', next);
        tree = h.renderForm();
        const snap = h.inspectField(tree, 'cred');
        h.assertSameInputIdentity(base, snap, `secret ${fieldType} value "${next}"`, { expectFocused: true });
        expect(snap.inputProps.value).toBe(next);
      }

      h.typeField(tree, 'cred', '');
      expect(h.changes.at(-1)).toEqual(['cred', REDACTED]);
      tree = h.renderForm();
      h.assertSameInputIdentity(base, h.inspectField(tree, 'cred'), `secret ${fieldType} back to empty`, { expectFocused: true });
      expect(h.findButtonInField(tree, 'cred', '清除')).toBeDefined();

      h.clickFieldButton(tree, 'cred', '清除');
      expect(h.changes.at(-1)).toEqual(['cred', '']);
      tree = h.renderForm();
      h.assertSameInputIdentity(base, h.inspectField(tree, 'cred'), `secret ${fieldType} pending clear`);
      expect(h.findButtonInField(tree, 'cred', '撤销清除')).toBeDefined();

      h.focusFieldInput(tree, 'cred');
      h.typeField(tree, 'cred', 'new');
      tree = h.renderForm();
      h.assertSameInputIdentity(base, h.inspectField(tree, 'cred'), `secret ${fieldType} typing during pending clear`, { expectFocused: true });

      h.setSavedValues({ cred: '' });
      h.setValues({ cred: '' });
      tree = h.renderForm();
      h.assertSameInputIdentity(base, h.inspectField(tree, 'cred'), `secret ${fieldType} saved cleared`, { expectFocused: true });
      expect(h.findButtonInField(tree, 'cred', '清除')).toBeUndefined();
      expect(h.findButtonInField(tree, 'cred', '撤销清除')).toBeUndefined();

      expect(h.rt.getComponentCounts(h.rt.components.Input)).toEqual(inputCounts);
      expect(h.rt.getHostCounts('input')).toEqual(hostCounts);
      h.unmount();
    },
  );

  it('keeps standalone secret mode (without savedValues) structurally stable across edit, clear, undo, and first save', () => {
    const fields: SettingsField[] = [
      { key: 'pw', label: '口令', type: 'password', placeholder: '输入口令' },
    ];

    // Case A: standalone starting from stored '__REDACTED__'.
    const stored = createHarness({
      fields,
      values: { pw: REDACTED },
    });
    let tree = stored.renderForm();
    const base = stored.inspectField(tree, 'pw');
    expect(base.slotType).toBe('div');
    expect(stored.findButtonInField(tree, 'pw', '清除')).toBeDefined();
    stored.focusFieldInput(tree, 'pw');

    for (const next of ['a', 'ab', '密钥']) {
      stored.typeField(tree, 'pw', next);
      tree = stored.renderForm();
      stored.assertSameInputIdentity(base, stored.inspectField(tree, 'pw'), `standalone stored typing "${next}"`, { expectFocused: true });
    }

    stored.typeField(tree, 'pw', '');
    expect(stored.changes.at(-1)).toEqual(['pw', REDACTED]);
    tree = stored.renderForm();
    stored.assertSameInputIdentity(base, stored.inspectField(tree, 'pw'), 'standalone stored delete to empty', { expectFocused: true });
    expect(stored.findButtonInField(tree, 'pw', '清除')).toBeDefined();

    stored.clickFieldButton(tree, 'pw', '清除');
    expect(stored.changes.at(-1)).toEqual(['pw', '']);
    tree = stored.renderForm();
    stored.assertSameInputIdentity(base, stored.inspectField(tree, 'pw'), 'standalone single-click clear');
    expect(stored.findButtonInField(tree, 'pw', '撤销清除')).toBeDefined();

    stored.clickFieldButton(tree, 'pw', '撤销清除');
    expect(stored.changes.at(-1)).toEqual(['pw', REDACTED]);
    tree = stored.renderForm();
    stored.assertSameInputIdentity(base, stored.inspectField(tree, 'pw'), 'standalone single-click undo');
    expect(stored.findButtonInField(tree, 'pw', '清除')).toBeDefined();

    stored.clickFieldButton(tree, 'pw', '清除');
    tree = stored.renderForm();
    stored.focusFieldInput(tree, 'pw');
    stored.typeField(tree, 'pw', 'new');
    tree = stored.renderForm();
    stored.assertSameInputIdentity(base, stored.inspectField(tree, 'pw'), 'standalone type during pending clear', { expectFocused: true });
    stored.typeField(tree, 'pw', '');
    expect(stored.changes.at(-1)).toEqual(['pw', REDACTED]);
    stored.unmount();

    // Case B: standalone starting unconfigured -> typing -> first save transitions to '__REDACTED__'.
    const fresh = createHarness({
      fields,
      values: {},
    });
    let freshTree = fresh.renderForm();
    const freshBase = fresh.inspectField(freshTree, 'pw');
    expect(freshBase.slotType).toBe('div');
    fresh.focusFieldInput(freshTree, 'pw');

    fresh.typeField(freshTree, 'pw', 'k');
    freshTree = fresh.renderForm();
    fresh.assertSameInputIdentity(freshBase, fresh.inspectField(freshTree, 'pw'), 'standalone unconfigured typing', { expectFocused: true });
    fresh.typeField(freshTree, 'pw', '');
    expect(fresh.changes.at(-1)).toEqual(['pw', '']);

    fresh.setValues({ pw: REDACTED });
    freshTree = fresh.renderForm();
    fresh.assertSameInputIdentity(freshBase, fresh.inspectField(freshTree, 'pw'), 'standalone first save -> REDACTED', { expectFocused: true });
    expect(fresh.findButtonInField(freshTree, 'pw', '清除')).toBeDefined();
    fresh.unmount();
  });

  it('keeps number (with and without unit) and text fields cleanly laid out and structurally stable', () => {
    const fields: SettingsField[] = [
      { key: 'timeout', label: '超时时间 (秒)', type: 'number', placeholder: '默认 30' },
      { key: 'retries', label: '重试次数', type: 'number', placeholder: '默认 3' },
      { key: 'note', label: '备注说明', type: 'text', placeholder: '输入说明' },
    ];
    const h = createHarness({
      fields,
      values: { timeout: 30, retries: 3, note: 'demo' },
    });

    let tree = h.renderForm();

    // Number with unit: stripped label, 'div' -> [Input, span('秒')].
    expect(h.findLabelText(tree, 'timeout')).toBe('超时时间');
    const timeoutBase = h.inspectField(tree, 'timeout');
    expect(timeoutBase.slotType).toBe('div');
    expect(timeoutBase.inputProps.type).toBe('text');
    expect(timeoutBase.inputProps.inputMode).toBe('decimal');
    expect(String(timeoutBase.inputProps.className ?? '')).toContain('tabular-nums');
    expect(timeoutBase.renderedSiblingFibers).toHaveLength(1);
    expect(timeoutBase.renderedSiblingFibers[0]!.type).toBe('span');
    expect(textOfHost(timeoutBase.renderedSiblingFibers[0]!)).toBe('秒');
    expect(h.findButtonInField(tree, 'timeout', '清除')).toBeUndefined();

    // Number without unit: clean single-row Input with no unit badge or clear button.
    const retriesBase = h.inspectField(tree, 'retries');
    expect(retriesBase.inputProps.type).toBe('text');
    expect(retriesBase.inputProps.inputMode).toBe('decimal');
    expect(String(retriesBase.inputProps.className ?? '')).toContain('tabular-nums');
    if (retriesBase.slotType === 'div') {
      expect(retriesBase.slotWrapperClassName).toContain('flex');
      expect(retriesBase.slotWrapperClassName).toContain('items-center');
      expect(retriesBase.slotWrapperClassName).toContain('min-w-0');
      expect(retriesBase.renderedSiblingFibers).toHaveLength(0);
    } else {
      expect(retriesBase.slotType).toBe(h.rt.components.Input);
    }
    expect(h.findButtonInField(tree, 'retries', '清除')).toBeUndefined();
    expect(h.findButtonInField(tree, 'retries', '撤销清除')).toBeUndefined();

    // Text field: clean single-row Input with min-w-0 and no stray siblings.
    const noteBase = h.inspectField(tree, 'note');
    expect(noteBase.inputProps.type).toBe('text');
    expect(String(noteBase.inputProps.className ?? '')).toContain('min-w-0');
    if (noteBase.slotType === 'div') {
      expect(noteBase.slotWrapperClassName).toContain('flex');
      expect(noteBase.slotWrapperClassName).toContain('items-center');
      expect(noteBase.slotWrapperClassName).toContain('min-w-0');
      expect(noteBase.renderedSiblingFibers).toHaveLength(0);
    } else {
      expect(noteBase.slotType).toBe(h.rt.components.Input);
    }
    expect(h.findButtonInField(tree, 'note', '清除')).toBeUndefined();

    // Edits keep each control mounted and preserve parsed number / string emissions.
    h.focusFieldInput(tree, 'timeout');
    h.typeField(tree, 'timeout', '');
    expect(h.changes.at(-1)).toEqual(['timeout', null]);
    tree = h.renderForm();
    h.assertSameInputIdentity(timeoutBase, h.inspectField(tree, 'timeout'), 'timeout cleared', { expectFocused: true });
    h.typeField(tree, 'timeout', '60');
    expect(h.changes.at(-1)).toEqual(['timeout', 60]);
    tree = h.renderForm();
    h.assertSameInputIdentity(timeoutBase, h.inspectField(tree, 'timeout'), 'timeout updated', { expectFocused: true });

    h.focusFieldInput(tree, 'retries');
    h.typeField(tree, 'retries', '');
    expect(h.changes.at(-1)).toEqual(['retries', null]);
    tree = h.renderForm();
    h.assertSameInputIdentity(retriesBase, h.inspectField(tree, 'retries'), 'retries cleared', { expectFocused: true });
    h.typeField(tree, 'retries', '5');
    expect(h.changes.at(-1)).toEqual(['retries', 5]);
    tree = h.renderForm();
    h.assertSameInputIdentity(retriesBase, h.inspectField(tree, 'retries'), 'retries updated', { expectFocused: true });

    h.focusFieldInput(tree, 'note');
    h.typeField(tree, 'note', 'updated');
    expect(h.changes.at(-1)).toEqual(['note', 'updated']);
    tree = h.renderForm();
    h.assertSameInputIdentity(noteBase, h.inspectField(tree, 'note'), 'note updated', { expectFocused: true });
    h.unmount();
  });

  it('keeps sibling fields and validation error transitions isolated from secret input identity', () => {
    const fields: SettingsField[] = [
      { key: 'note', label: '说明', type: 'text', placeholder: '输入说明' },
      { key: 'pass', label: '主密钥', type: 'password', secret: true, placeholder: '输入主密钥' },
      { key: 'timeout', label: '超时 (秒)', type: 'number' },
      { key: 'retries', label: '重试', type: 'number' },
    ];
    const h = createHarness({
      fields,
      values: { note: 'hello', pass: REDACTED, timeout: 10, retries: 2 },
      savedValues: { pass: REDACTED },
    });

    let tree = h.renderForm();
    const noteBase = h.inspectField(tree, 'note');
    const passBase = h.inspectField(tree, 'pass');
    const timeoutBase = h.inspectField(tree, 'timeout');
    const retriesBase = h.inspectField(tree, 'retries');
    const inputCounts = h.rt.getComponentCounts(h.rt.components.Input);
    const hostCounts = h.rt.getHostCounts('input');

    h.focusFieldInput(tree, 'pass');
    h.typeField(tree, 'pass', 'a');
    h.setErrors({ pass: '长度不足' });
    tree = h.renderForm();

    h.assertSameInputIdentity(noteBase, h.inspectField(tree, 'note'), 'sibling note after pass edit');
    h.assertSameInputIdentity(passBase, h.inspectField(tree, 'pass'), 'pass after edit + error', { expectFocused: true });
    h.assertSameInputIdentity(timeoutBase, h.inspectField(tree, 'timeout'), 'sibling timeout after pass edit');
    h.assertSameInputIdentity(retriesBase, h.inspectField(tree, 'retries'), 'sibling retries after pass edit');
    expect(collectFibers(tree, (f) => f.props.role === 'alert')).toHaveLength(1);

    h.setErrors(undefined);
    h.typeField(tree, 'pass', '');
    tree = h.renderForm();
    h.assertSameInputIdentity(passBase, h.inspectField(tree, 'pass'), 'pass after clearing error + empty', { expectFocused: true });
    expect(h.findButtonInField(tree, 'pass', '清除')).toBeDefined();

    expect(h.rt.getComponentCounts(h.rt.components.Input)).toEqual(inputCounts);
    expect(h.rt.getHostCounts('input')).toEqual(hostCounts);
    h.unmount();
  });
});
