import { renderQuitSessions } from '../src/components/QuitSessionList.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import type { ComputeSession } from '@stelaxis/plugin-sdk';
import { QuitGuardModal } from '../src/components/QuitGuardModal.js';
import { createQuitGuardController, runQuitGuardCheck } from '../src/components/quitGuardCheck.js';
import { getQuitSessionProtection, recheckQuitStopTargets } from '../src/components/quitGuardSessions.js';
import { EventStreamProvider } from '../src/lib/eventStream.js';
import { ToastProvider } from '../src/lib/toast.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODAL_PATH = path.resolve(HERE, '../src/components/QuitGuardModal.tsx');
const CHECK_PATH = path.resolve(HERE, '../src/components/quitGuardCheck.ts');
const SESSIONS_PATH = path.resolve(HERE, '../src/components/quitGuardSessions.ts');
const FORBIDDEN_STATUS_LITERALS = new Set(['ACTIVE_RUN_STATUSES', 'preflight', 'downloading', 'starting', 'running', 'stopping']);
const MODAL_JS = ts.transpileModule(fs.readFileSync(MODAL_PATH, 'utf8'), {
  fileName: 'QuitGuardModal.tsx', compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

const parseFile = (p: string, k: ts.ScriptKind): ts.SourceFile => ts.createSourceFile(p, fs.readFileSync(p, 'utf8'), ts.ScriptTarget.Latest, true, k);
function collect<T extends ts.Node>(root: ts.Node, guard: (node: ts.Node) => node is T): T[] {
  const out: T[] = [];
  const visit = (n: ts.Node): void => { if (guard(n)) out.push(n); ts.forEachChild(n, visit); };
  visit(root); return out;
}
function hasAncestor(node: ts.Node, pred: (a: ts.Node) => boolean): boolean {
  for (let cur = node.parent; cur; cur = cur.parent) if (pred(cur)) return true;
  return false;
}
const callNames = (root: ts.Node, sf: ts.SourceFile): string[] => collect(root, ts.isCallExpression).map((c) => c.expression.getText(sf));
const getVarArrow = (sf: ts.SourceFile, name: string): ts.ArrowFunction => {
  const decl = collect(sf, ts.isVariableDeclaration).find((d) => ts.isIdentifier(d.name) && d.name.text === name && d.initializer && ts.isArrowFunction(d.initializer));
  expect(decl?.initializer, `missing arrow ${name}`).toBeDefined();
  return decl!.initializer as ts.ArrowFunction;
};
const getPropInit = (obj: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined =>
  obj.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === name)?.initializer;
const getJsxAttr = (opening: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | undefined =>
  opening.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && ts.isIdentifier(p.name) && p.name.text === name);
const buttonsByLabel = (sf: ts.SourceFile, label: string): ts.JsxElement[] =>
  collect(sf, ts.isJsxElement).filter((el) => el.openingElement.tagName.getText(sf) === 'Button' && el.children.map((c) => c.getText(sf)).join('').includes(label));
const isPkg = (spec: string, pkg: string): boolean => spec === pkg || spec.startsWith(`${pkg}/`);
const isTypeOnlyImport = (decl: ts.ImportDeclaration): boolean => {
  const c = decl.importClause;
  return Boolean(c && (c.isTypeOnly || (!c.name && c.namedBindings && ts.isNamedImports(c.namedBindings) && c.namedBindings.elements.length > 0 && c.namedBindings.elements.every((el) => el.isTypeOnly))));
};

interface VNode { type: unknown; props?: Record<string, unknown> }
interface Btn { disabled: boolean; onClick?: () => unknown }
interface SessionsReply { complete?: boolean; sessions: ComputeSession[]; errors: { providerId: string; error: string }[] }
interface HarnessOpts {
  fetchSessions: (call: number) => Promise<SessionsReply> | SessionsReply;
  onStop?: (session: ComputeSession) => Promise<void> | void;
  confirmQuit?: () => Promise<void> | void;
}

const mkSession = (name: string): ComputeSession => ({ id: `id-${name}`, name, providerId: 'fixture', hardware: 'L4', status: 'running', accountId: 'test-account', endpoint: `test-${name}`, startedAt: '2026-12-26T12:00:00.000Z' });
const OLD_A_REPLY: SessionsReply = { complete: true, sessions: [mkSession('old-A')], errors: [{ providerId: 'other', error: 'offline' }] };
const deferred = <T = void>() => { let resolve!: (v: T) => void; return { promise: new Promise<T>((r) => { resolve = r; }), resolve }; };
const tick = async (): Promise<void> => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); await new Promise<void>((r) => setImmediate(r)); };
const isVNode = (v: unknown): v is VNode => typeof v === 'object' && v !== null && 'type' in v;
const textOf = (n: unknown): string => (typeof n === 'string' || typeof n === 'number' ? String(n) : Array.isArray(n) ? n.map(textOf).join('') : isVNode(n) ? textOf(n.props?.children) : '');

function createModalHarness(opts: HarnessOpts) {
  const states: unknown[] = [];
  const effectDeps: (unknown[] | undefined)[] = [];
  const cleanups: ((() => void) | undefined)[] = [];
  const stops: string[] = [];
  const toasts: { level: string; title: string; detail?: string }[] = [];
  let [ix, effectIx, confirmCalls, cancelCalls, sessionCalls] = [0, 0, 0, 0, 0];
  let pending: (() => void)[] = [];
  let quitHandler: (() => void) | null = null;
  const subscribe = () => () => {};
  const toast = (level: string, title: string, detail?: string) => { toasts.push({ level, title, detail }); };

  const react = {
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const k = ix++;
      if (!(k in states)) states[k] = typeof init === 'function' ? (init as () => T)() : init;
      return [states[k] as T, (v) => { states[k] = typeof v === 'function' ? (v as (p: T) => T)(states[k] as T) : v; }];
    },
    useRef<T>(init: T): { current: T } { return react.useState({ current: init })[0]; },
    useEffect(fn: () => void | (() => void), deps?: unknown[]): void {
      const k = effectIx++;
      const prev = effectDeps[k];
      if (!prev || !deps || deps.length !== prev.length || deps.some((v, i) => !Object.is(v, prev[i]))) {
        effectDeps[k] = deps;
        pending.push(() => { cleanups[k]?.(); const c = fn(); cleanups[k] = typeof c === 'function' ? c : undefined; });
      }
    },
  };
  const jsx = (type: unknown, props?: Record<string, unknown>): VNode => ({ type, props });
  const deps: Record<string, unknown> = {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'lucide-react': { AlertTriangle: 'AlertTriangle', ShieldCheck: 'ShieldCheck', Shield: 'Shield' },
    '@stelaxis/ui': { Modal: 'Modal', Button: 'Button', Badge: 'Badge' },
    '../lib/eventStream.js': { useEventStream: () => ({ subscribe }) },
    '../lib/toast.js': { useToast: () => ({ toast }) },
    './quitGuardCheck.js': { createQuitGuardController },
    './QuitSessionList.js': { renderQuitSessions },
    './quitGuardSessions.js': { getQuitSessionProtection, recheckQuitStopTargets },
    '../lib/desktopBridge.js': {
      setCloseToTray: () => {},
      cancelDesktopQuit: async () => { cancelCalls += 1; },
      getDesktopQuitRequest: () => 'test-request',
      validateDesktopQuitRequest: async () => true,
      onDesktopQuitRequested: async (fn: () => void) => { quitHandler = fn; return () => { if (quitHandler === fn) quitHandler = null; }; },
      confirmDesktopQuit: async () => { confirmCalls += 1; await opts.confirmQuit?.(); },
    },
    '../lib/api.js': {
      apiFetch: async (url: string, init?: { body?: string }) => {
        if (url === '/api/core/settings') return { scopes: [] };
        if (url === '/api/core/health') return { ok: true, runsActive: 0 };
        if (url === '/api/core/compute/sessions?fresh=1') return opts.fetchSessions(++sessionCalls);
        if (url === '/api/core/compute/stop') {
          const { session } = JSON.parse(init?.body ?? '{}') as { session: ComputeSession };
          stops.push(session.name); await opts.onStop?.(session); return {};
        }
        throw new Error(`unexpected isolated apiFetch url: ${url}`);
      },
    },
  };
  const mod: { QuitGuardModal?: () => VNode } = {};
  (new Function('exports', 'require', MODAL_JS) as (e: Record<string, unknown>, r: (id: string) => unknown) => void)(
    mod, (id) => { expect(Object.hasOwn(deps, id), `unexpected module ${id}`).toBe(true); return deps[id]; },
  );

  const render = () => {
    ix = 0; effectIx = 0; pending = [];
    const tree = mod.QuitGuardModal!();
    for (const run of pending) run();
    const rawButtons: Record<string, Btn> = {};
    const walk = (n: unknown): void => {
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (!isVNode(n)) return;
      if (n.type === 'Button') rawButtons[textOf(n.props?.children)] = { disabled: Boolean(n.props?.disabled), onClick: n.props?.onClick as (() => unknown) | undefined };
      walk(n.props?.children);
    };
    walk(tree);
    const open = Boolean(tree.props?.open);
    return { open, title: String(tree.props?.title ?? ''), onClose: tree.props?.onClose as () => void, bodyText: open ? textOf(tree.props?.children) : '', buttons: open ? rawButtons : {}, rawButtons };
  };
  return {
    render, triggerQuit: () => quitHandler?.(),
    unmount: () => { for (let i = 0; i < cleanups.length; i += 1) { cleanups[i]?.(); cleanups[i] = undefined; } },
    stops, toasts, getConfirmCalls: () => confirmCalls, getCancelCalls: () => cancelCalls,
  };
}

const bootModal = async (opts: HarnessOpts) => { const h = createModalHarness(opts); h.render(); await tick(); h.triggerQuit(); await tick(); return h; };

describe('QuitGuardModal React 19 render, 0012 bindings, interactive behavior, and static guardrails', () => {
  it('loads and renders QuitGuardModal safely via React 19 renderToStaticMarkup', () => {
    expect([typeof QuitGuardModal, typeof createQuitGuardController, typeof runQuitGuardCheck]).toEqual(['function', 'function', 'function']);
    expect(renderToStaticMarkup(React.createElement(QuitGuardModal))).toBe('');
    const queryClient = new QueryClient();
    try {
      const renderHost = (children: React.ReactNode) => renderToStaticMarkup(React.createElement(
        QueryClientProvider, { client: queryClient },
        React.createElement(ToastProvider, null, React.createElement(EventStreamProvider, null, children)),
      ));
      const content = React.createElement('main', null, '工作台内容');
      const html = renderHost(React.createElement(React.Fragment, null, content, React.createElement(QuitGuardModal)));
      expect(html).toContain('<main>工作台内容</main>');
      expect(html).toBe(renderHost(content));
      expect(html).not.toContain('role="dialog"');
      expect(html).not.toContain('data-testid="toast-region"');
    } finally { queryClient.clear(); }
  });

  it('wires 0012 controller callbacks, checking/confirming states, Modal.onClose, and action guards', () => {
    const sf = parseFile(MODAL_PATH, ts.ScriptKind.TSX);
    const obj = collect(sf, ts.isCallExpression).find((c) => c.expression.getText(sf) === 'createQuitGuardController')?.arguments[0] as ts.ObjectLiteralExpression;
    expect(ts.isObjectLiteralExpression(obj)).toBe(true);
    expect([getPropInit(obj, 'fetchJson')?.getText(sf), getPropInit(obj, 'confirmQuit')?.getText(sf)]).toEqual(['apiFetch', 'confirmDesktopQuit']);
    for (const cb of ['onCheckStart', 'onPrompt', 'onConfirmStart', 'onConfirmEnd', 'onClose'] as const) expect(getPropInit(obj, cb)).toBeDefined();

    const onDesktopQuit = getPropInit(obj, 'onDesktopQuitRequested')!;
    expect(collect(onDesktopQuit, ts.isIfStatement).some((n) => n.expression.getText(sf) === '!stoppingRef.current' && callNames(n.thenStatement, sf).includes('handler'))).toBe(true);
    expect(getPropInit(obj, 'onCheckStart')!.getText(sf)).toMatch(/clearPromptView\(\)[\s\S]*setChecking\(true\)/);
    expect(getPropInit(obj, 'onPrompt')!.getText(sf)).toContain('getPromptEpoch');
    expect(getPropInit(obj, 'onConfirmStart')!.getText(sf)).toMatch(/setConfirming\(true\)[\s\S]*clearPromptView\(\)[\s\S]*setOpen\(false\)/);
    expect(getPropInit(obj, 'onConfirmEnd')!.getText(sf)).toContain('setConfirming(false)');

    const mountEffect = collect(sf, ts.isCallExpression).find((c) => c.expression.getText(sf) === 'useEffect' && c.arguments[0] && callNames(c.arguments[0], sf).includes('controller.mount'))!;
    const [onCloseProp, onConfirmStartProp, retryFn] = [getPropInit(obj, 'onClose')!, getPropInit(obj, 'onConfirmStart')!, getVarArrow(sf, 'handleRetryCheck')];
    const setOpenFalse = collect(sf, ts.isCallExpression).filter((c) => c.expression.getText(sf) === 'setOpen' && c.arguments[0]?.getText(sf) === 'false');
    expect(setOpenFalse.length).toBeGreaterThanOrEqual(3);
    for (const call of setOpenFalse) expect(hasAncestor(call, (a) => a === onCloseProp || a === onConfirmStartProp || a === mountEffect || a === retryFn)).toBe(true);

    const modalOnClose = getJsxAttr(collect(sf, ts.isJsxElement).find((el) => el.openingElement.tagName.getText(sf) === 'Modal')!.openingElement, 'onClose')!;
    expect(modalOnClose.getText(sf)).toMatch(/!stopping\s*&&\s*!stoppingRef\.current\s*&&\s*!confirming\s*&&\s*!controller\.isConfirming\(\)\s*&&\s*controller\.cancelQuit\(\)/);
    expect(callNames(modalOnClose, sf)).toEqual(['controller.isConfirming', 'controller.cancelQuit']);

    const cancelBtns = buttonsByLabel(sf, '取消退出');
    expect([cancelBtns.length, callNames(getJsxAttr(cancelBtns[0]!.openingElement, 'onClick')!, sf)]).toEqual([1, ['controller.cancelQuit']]);
    expect(getJsxAttr(cancelBtns[0]!.openingElement, 'disabled')?.getText(sf)).toMatch(/stopping\s*\|\|\s*confirming/);
    expect((retryFn.body as ts.Block).statements[0]?.getText(sf)).toMatch(/stoppingRef\.current\s*\|\|\s*controller\.isChecking\(\)\s*\|\|\s*controller\.isConfirming\(\)\s*\|\|\s*controller\.isConfirmed\(\)/);
    for (const b of buttonsByLabel(sf, '重试核查')) expect(getJsxAttr(b.openingElement, 'onClick')?.getText(sf)).toContain('handleRetryCheck');

    const [explicitFn, stopFn] = [getVarArrow(sf, 'handleExplicitQuit'), getVarArrow(sf, 'handleStopAllAndQuit')];
    expect((explicitFn.body as ts.Block).statements[0]?.getText(sf)).toMatch(/promptEpoch === null\s*\|\|\s*!controller\.isActionable\(promptEpoch\)/);
    expect(explicitFn.getText(sf)).toContain('await controller.confirmExplicitQuit()');
    expect((stopFn.body as ts.Block).statements[0]?.getText(sf)).toMatch(/promptEpoch === null\s*\|\|\s*!controller\.isActionable\(promptEpoch\)/);
    expect([stopFn.getText(sf).includes('controller.getLatestPromptState(promptEpoch)'), stopFn.getText(sf).includes('controller.syncRemainingBillingSessions(promptEpoch, remaining)'), stopFn.getText(sf).includes('controller.cancelPendingCheck')]).toEqual([true, true, false]);
    expect([collect(sf, ts.isStringLiteralLike).filter((l) => l.text === '/api/core/compute/stop').length, collect(parseFile(CHECK_PATH, ts.ScriptKind.TS), ts.isStringLiteralLike).some((l) => l.text === '/api/core/compute/stop')]).toEqual([1, false]);
    for (const b of [...buttonsByLabel(sf, '保留会话并退出'), ...buttonsByLabel(sf, '仍要退出')]) expect(getJsxAttr(b.openingElement, 'onClick')?.getText(sf)).toContain('handleExplicitQuit');
    expect(getJsxAttr(buttonsByLabel(sf, '全部停卡并退出')[0]!.openingElement, 'onClick')?.getText(sf)).toContain('handleStopAllAndQuit');
  });

  it('disables/hides stale actions in retry pending and confirming states while keeping cancel/close in pending', async () => {
    const retryGate = deferred<SessionsReply>();
    const h1 = await bootModal({ fetchSessions: (n) => (n === 1 ? OLD_A_REPLY : retryGate.promise) });
    const init = h1.render();
    expect([init.open, init.title, Object.keys(init.buttons).sort()]).toEqual([true, '检测到仍有计费中的云端算力会话', ['保留会话并退出', '全部停卡并退出', '取消退出', '重试核查']]);
    const [staleStop, staleExplicit] = [init.buttons['全部停卡并退出']!.onClick!, init.buttons['保留会话并退出']!.onClick!];

    init.buttons['重试核查']!.onClick!(); await tick();
    const pending = h1.render();
    expect([pending.open, pending.title, pending.title.includes('活跃任务'), pending.bodyText.includes('正在重新核查'), pending.bodyText.includes('old-A')]).toEqual([true, '正在核查运行与云端状态...', false, true, false]);
    expect([Object.keys(pending.buttons), pending.buttons['取消退出']!.disabled]).toEqual([['取消退出'], false]);
    await staleStop(); await staleExplicit(); await tick();
    expect([h1.stops, h1.getConfirmCalls()]).toEqual([[], 0]);

    pending.onClose(); await tick();
    retryGate.resolve({ complete: true, sessions: [mkSession('late-X')], errors: [] }); await tick();
    expect([h1.render().open, h1.stops, h1.getConfirmCalls(), h1.getCancelCalls()]).toEqual([false, [], 0, 1]);
    h1.unmount();

    const confirmGate = deferred();
    const h2 = await bootModal({ fetchSessions: (n) => (n === 1 ? OLD_A_REPLY : { complete: true, sessions: [], errors: [] }), confirmQuit: () => confirmGate.promise });
    const before = h2.render();
    const oldStop2 = before.buttons['全部停卡并退出']!.onClick!;
    before.buttons['重试核查']!.onClick!(); await tick();
    const confirming = h2.render();
    expect([confirming.open, confirming.rawButtons['取消退出']?.disabled, confirming.rawButtons['全部停卡并退出']]).toEqual([false, true, undefined]);
    confirming.onClose(); await oldStop2(); await tick();
    expect([h2.stops, h2.getConfirmCalls()]).toEqual([[], 1]);
    confirmGate.resolve(); await tick(); h2.unmount();
  });

  it('binds fresh valid results strictly to latest session, handles explicit quit failure, and aborts stops on unmount', async () => {
    const stopGate = deferred();
    const h1 = await bootModal({ fetchSessions: (n) => (n === 1 ? OLD_A_REPLY : { complete: true, sessions: [mkSession('fresh-B')], errors: [] }), onStop: () => stopGate.promise });
    const epoch1 = h1.render();
    const [staleStopA, staleExplicitA] = [epoch1.buttons['全部停卡并退出']!.onClick!, epoch1.buttons['保留会话并退出']!.onClick!];
    epoch1.buttons['重试核查']!.onClick!(); await tick();
    const epoch2 = h1.render();
    expect([epoch2.open, epoch2.bodyText.includes('fresh-B'), epoch2.bodyText.includes('old-A'), Object.keys(epoch2.buttons).sort()]).toEqual([true, true, false, ['保留会话并退出', '全部停卡并退出', '取消退出']]);
    await staleStopA(); await staleExplicitA(); await tick();
    expect([h1.stops, h1.getConfirmCalls(), h1.render().open]).toEqual([[], 0, true]);

    const stopPromise = epoch2.buttons['全部停卡并退出']!.onClick!(); await tick();
    const stoppingView = h1.render();
    expect([stoppingView.buttons['取消退出']?.disabled, stoppingView.buttons['保留会话并退出']?.disabled, stoppingView.buttons['正在全部释放...']?.disabled]).toEqual([true, true, true]);
    stoppingView.onClose(); stopGate.resolve(); await stopPromise; await tick();
    expect([h1.stops, h1.getConfirmCalls(), h1.render().open]).toEqual([['fresh-B'], 1, false]);
    h1.unmount();

    let attempt = 0;
    const h2 = await bootModal({
      fetchSessions: (n) => (n === 1 ? OLD_A_REPLY : { complete: true, sessions: [mkSession('fresh-B')], errors: [] }),
      confirmQuit: async () => { if (++attempt === 1) throw new Error('ipc denied'); },
    });
    h2.render().buttons['重试核查']!.onClick!(); await tick();
    const freshView = h2.render();
    const staleStopB = freshView.buttons['全部停卡并退出']!.onClick!;
    await freshView.buttons['保留会话并退出']!.onClick!(); await tick();
    const errView = h2.render();
    expect([errView.open, errView.title, h2.toasts[0]?.title, errView.bodyText.includes('fresh-B'), errView.buttons['全部停卡并退出']]).toEqual([true, '退出前无法核查运行与计费状态', '退出确认失败，请重试', false, undefined]);
    await staleStopB(); await tick();
    await errView.buttons['仍要退出']!.onClick!(); await tick();
    expect([h2.getConfirmCalls(), h2.getCancelCalls(), h2.stops, h2.render().open]).toEqual([2, 0, [], false]);
    h2.unmount();

    const midGate = deferred();
    const h3 = await bootModal({ fetchSessions: () => ({ complete: true, sessions: [mkSession('B1'), mkSession('B2')], errors: [] }), onStop: () => midGate.promise });
    const midPromise = h3.render().buttons['全部停卡并退出']!.onClick!(); await tick();
    h3.unmount(); midGate.resolve(); await midPromise; await tick();
    expect([h3.stops, h3.getConfirmCalls()]).toEqual([['B1'], 0]);
  });

  it('enforces static redlines on quitGuardCheck.ts and QuitGuardModal.tsx', () => {
    for (const [filePath, kind] of [[CHECK_PATH, ts.ScriptKind.TS], [SESSIONS_PATH, ts.ScriptKind.TS], [MODAL_PATH, ts.ScriptKind.TSX]] as const) {
      const sf = parseFile(filePath, kind);
      const imports = collect(sf, ts.isImportDeclaration);
      const sdkImports = imports.filter((d) => ts.isStringLiteral(d.moduleSpecifier) && isPkg(d.moduleSpecifier.text, '@stelaxis/plugin-sdk'));
      expect([sdkImports.length > 0, sdkImports.every(isTypeOnlyImport), imports.filter((d) => ts.isStringLiteral(d.moduleSpecifier) && isPkg(d.moduleSpecifier.text, 'zod')).length]).toEqual([true, true, 0]);
      for (const exp of collect(sf, ts.isExportDeclaration))
        if (exp.moduleSpecifier && ts.isStringLiteral(exp.moduleSpecifier)) expect(isPkg(exp.moduleSpecifier.text, '@stelaxis/plugin-sdk') || isPkg(exp.moduleSpecifier.text, 'zod')).toBe(false);
      for (const call of collect(sf, ts.isCallExpression)) {
        const arg = call.arguments[0];
        if ((call.expression.kind === ts.SyntaxKind.ImportKeyword || call.expression.getText(sf) === 'require') && arg && ts.isStringLiteralLike(arg))
          expect(isPkg(arg.text, '@stelaxis/plugin-sdk') || isPkg(arg.text, 'zod')).toBe(false);
      }
      const ids = collect(sf, ts.isIdentifier).map((id) => id.text);
      const computeStatusNames = new Set(['runningComputeSessionStatus', 'computeSessionStatuses']);
      const hasForbiddenStatus = (literal: ts.StringLiteralLike): boolean =>
        FORBIDDEN_STATUS_LITERALS.has(literal.text)
        && !(filePath === SESSIONS_PATH && ['starting', 'running', 'stopping'].includes(literal.text)
          && hasAncestor(literal, (n) => ts.isVariableDeclaration(n) && computeStatusNames.has(n.name.getText(sf))));
      expect([ids.includes('setInterval'), ids.includes('ACTIVE_RUN_STATUSES'), collect(sf, ts.isStringLiteralLike).some((l) => l.text.includes('setInterval') || l.text.includes('/api/core/runs') || hasForbiddenStatus(l))]).toEqual([false, false, false]);
    }
    const modalReact = collect(parseFile(MODAL_PATH, ts.ScriptKind.TSX), ts.isImportDeclaration).find((d) => ts.isStringLiteral(d.moduleSpecifier) && d.moduleSpecifier.text === 'react');
    const hooks = modalReact?.importClause?.namedBindings && ts.isNamedImports(modalReact.importClause.namedBindings) ? modalReact.importClause.namedBindings.elements.map((e) => e.name.text).sort() : [];
    expect(hooks).toEqual(['useEffect', 'useRef', 'useState']);
  });
});
