import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelPackMeta } from '@stelaxis/plugin-sdk';

interface Bucket { states: unknown[]; memos: { d?: unknown[]; v: unknown }[]; deps: (unknown[] | undefined)[]; clean: ((() => void) | undefined)[]; idSeq: number }
interface VNode { type: unknown; key: unknown; props: Record<string, unknown> }
interface Fiber { kind: 'el' | 'txt'; type: unknown; key: unknown; props: Record<string, unknown>; hooks: Bucket | null; rendered: Fiber | null; children: (Fiber | null)[]; text: string }

const rt = vi.hoisted(() => {
  const FRAG = Symbol.for('react.fragment');
  let cur: Bucket | null = null, si = 0, mi = 0, ei = 0, dirty = false, effects: (() => void)[] = [];
  const diff = (a?: unknown[], b?: unknown[]) => !a || !b || a.length !== b.length || b.some((v, i) => !Object.is(v, a[i]));
  const need = () => { if (!cur) throw new Error('hook outside render'); return cur; };
  const useState = <T,>(init: T | (() => T)): [T, (next: T | ((p: T) => T)) => void] => {
    const b = need(), k = si++;
    if (!(k in b.states)) b.states[k] = typeof init === 'function' ? (init as () => T)() : init;
    return [b.states[k] as T, (v) => { const p = b.states[k] as T, n = typeof v === 'function' ? (v as (x: T) => T)(p) : v; if (!Object.is(p, n)) { b.states[k] = n; dirty = true; } }];
  };
  const useRef = <T,>(v: T) => useState({ current: v })[0];
  const useId = () => { const b = need(); return useState(() => `:d${b.idSeq++}:`)[0]; };
  const useMemo = <T,>(fn: () => T, d?: unknown[]): T => { const b = need(), k = mi++; if (!b.memos[k] || diff(b.memos[k]?.d, d)) b.memos[k] = { d, v: fn() }; return b.memos[k]!.v as T; };
  const useCallback = <T extends (...args: never[]) => unknown>(fn: T, d?: unknown[]) => useMemo(() => fn, d);
  const useEffect = (fn: () => void | (() => void), d?: unknown[]) => {
    const b = need(), k = ei++;
    if (diff(b.deps[k], d)) { b.deps[k] = d; effects.push(() => { b.clean[k]?.(); const c = fn(); b.clean[k] = typeof c === 'function' ? c : undefined; }); }
  };
  const createElement = (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): VNode => {
    const p = { ...(props ?? {}) }, key = p.key ?? null; delete p.key;
    if (children.length === 1) p.children = children[0]; else if (children.length > 1) p.children = children;
    return { type, key, props: p };
  };
  const reactApi = { Fragment: FRAG, useState, useRef, useId, useMemo, useCallback, useEffect, useLayoutEffect: useEffect, createElement };
  const unmount = (f: Fiber | null) => { if (!f) return; unmount(f.rendered); f.children.forEach(unmount); f.hooks?.clean.forEach((c, i) => { c?.(); f.hooks!.clean[i] = undefined; }); };
  const isVNode = (v: unknown): v is VNode => typeof v === 'object' && v !== null && 'type' in v && 'props' in v;
  const hasKey = (k: unknown) => k !== undefined && k !== null;
  const kidsOf = (v: unknown): unknown[] => v === undefined ? [] : Array.isArray(v) ? v : [v];
  const reconcileKids = (old: (Fiber | null)[], raw: unknown): (Fiber | null)[] => {
    const next = kidsOf(raw);
    if (!next.some(c => isVNode(c) && hasKey(c.key))) {
      const out: (Fiber | null)[] = [];
      for (let i = 0; i < Math.max(old.length, next.length); i++) { if (i < next.length) out.push(reconcile(old[i] ?? null, next[i])); else unmount(old[i] ?? null); }
      return out;
    }
    const byKey = new Map<unknown, Fiber>(), plain: (Fiber | null)[] = [], used = new Set<Fiber>();
    old.forEach(c => { if (c?.kind === 'el' && hasKey(c.key)) byKey.set(c.key, c); else plain.push(c); });
    let pi = 0;
    const out = next.map(n => { const m = isVNode(n) && hasKey(n.key) ? byKey.get(n.key) ?? null : plain[pi++] ?? null; if (m) used.add(m); return reconcile(m, n); });
    old.forEach(c => { if (c && !used.has(c)) unmount(c); });
    return out;
  };
  const reconcile = (old: Fiber | null, node: unknown): Fiber | null => {
    if (node === null || node === undefined || typeof node === 'boolean') { unmount(old); return null; }
    if (typeof node === 'string' || typeof node === 'number') {
      const text = String(node);
      if (old?.kind === 'txt') { old.text = text; return old; }
      unmount(old);
      return { kind: 'txt', type: '#t', key: undefined, props: {}, hooks: null, rendered: null, children: [], text };
    }
    if (Array.isArray(node)) return reconcile(old, { type: FRAG, key: null, props: { children: node } });
    if (!isVNode(node)) return null;
    const fn = typeof node.type === 'function' ? (node.type as (p: Record<string, unknown>) => unknown)
      : typeof node.type === 'object' && node.type !== null && 'render' in node.type
        ? ((p: Record<string, unknown>) => (node.type as { render: (a: Record<string, unknown>, r: null) => unknown }).render(p, null)) : null;
    const same = old?.kind === 'el' && old.type === node.type && Object.is(old.key, node.key);
    if (!same) unmount(old);
    const f: Fiber = same && old ? (old.props = node.props, old)
      : { kind: 'el', type: node.type, key: node.key, props: node.props, hooks: fn ? { states: [], memos: [], deps: [], clean: [], idSeq: 0 } : null, rendered: null, children: [], text: '' };
    if (typeof node.type === 'string' || node.type === FRAG || typeof node.type === 'symbol') f.children = reconcileKids(f.children, node.props.children);
    else if (fn) { const [pc, ps, pm, pe] = [cur, si, mi, ei]; cur = f.hooks; si = 0; mi = 0; ei = 0; try { f.rendered = reconcile(f.rendered, fn(node.props)); } finally { cur = pc; si = ps; mi = pm; ei = pe; } }
    return f;
  };
  const mount = (renderFn: () => VNode) => {
    let root: Fiber | null = null;
    const flush = (): Fiber => { for (let i = 0; i < 8; i++) { effects = []; dirty = false; root = reconcile(root, renderFn()); effects.forEach(e => e()); if (!dirty) break; } return root!; };
    return { flush, unmount: () => { unmount(root); root = null; } };
  };
  return { reactApi, mount };
});

vi.mock('react', () => ({ default: rt.reactApi, ...rt.reactApi }));
vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }));

import React from 'react';
import { fallbackOptimizers, optimizerIds, type OptimizerDescriptor } from '../src/trainFields.js';
import { Parameters } from '../src/workbench/Parameters.js';
import { PasteParameters } from '../src/workbench/PasteParameters.js';
import { VramBudgetBar } from '../src/workbench/VramBudgetBar.js';
import { get, locked, startSettings, update, type Catalog, type Data, type Form, type Host, type Mode, type Sheet } from '../src/workbench/state.js';

const textOf = (f: Fiber | null): string => !f ? '' : f.kind === 'txt' ? f.text : f.rendered ? textOf(f.rendered) : f.children.map(textOf).join('');
const findAll = (f: Fiber | null, pred: (n: Fiber) => boolean, out: Fiber[] = []): Fiber[] => {
  if (!f) return out;
  if (pred(f)) out.push(f);
  if (f.rendered) findAll(f.rendered, pred, out);
  f.children.forEach(c => findAll(c, pred, out));
  return out;
};
const byAria = (r: Fiber, label: string, tag?: string) => findAll(r, f => f.props['aria-label'] === label && (!tag || f.type === tag))[0];
const byBtn = (r: Fiber, label: string) => findAll(r, f => f.type === 'button' && textOf(f).includes(label))[0];
const fireChange = (node: Fiber | undefined, value: string) => { expect(node).toBeDefined(); (node!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value } }); };
const fireClick = (node: Fiber | undefined) => {
  expect(node).toBeDefined();
  (node!.props.onClick as (e: { currentTarget: { getBoundingClientRect: () => DOMRect } }) => void)({
    currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, right: 120, bottom: 32, width: 120, height: 32, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect },
  });
};

const mossPack: ModelPackMeta = {
  id: 'moss_image', name: 'MOSS Image', family: 'moss_image', inspectionFamily: 'moss_image', modality: 'image', version: '3.0.0',
  defaultHardware: 'A100', dominantResolution: 1024, assets: [], defaults: {}, optionsSchema: {}, estimatedSecPerStepL4: 8.5, entryModule: 'adapter.py',
  vram: { baseModelGb: 25.4, quantizedModelGb: 18.8, teOffloadSavingGb: 16.6, perBatch1024Gb: 3.1, rank32OverheadGb: 0.8, minVramGb: 24, targetVramGb: 40 },
};
const baseEngineConfig = (): Data => ({
  schemaVersion: 3, mode: 'engine', modelPackId: 'moss_image', jobName: 'initial_job', triggerWord: '',
  horizonMode: 'steps', steps: 2000, epochs: 10, batchSize: 1, gradAccum: 4, resolution: 1024,
  datasets: [{ id: 'moss-album', isReg: false, repeats: 1, weight: 1, resolution: [768] }],
  network: { type: 'lora', linearDim: 16, linearAlpha: 16, convDim: 0, convAlpha: 0, factor: -1, trainMain: true, trainTextEncoder: false, trainTextEncoder2: false },
  bucketing: { enabled: true, minRes: 256, maxRes: 1536, step: 64, noUpscale: false },
  caching: { cacheLatents: true, cacheLatentsToDisk: true, cacheTextEmbeddings: false, cacheTextEmbeddingsToDisk: false, ramCacheMb: 512 },
  optimizer: { type: 'adamw8bit', lr: 1e-4, weightDecay: 0.01, maxGradNorm: 1, gradExplodeThreshold: 10, args: {} },
  scheduler: { type: 'cosine', warmupSteps: 100, warmupRatio: null, numCycles: 1, power: 1, minLrRatio: 0, piecewisePoints: [] },
  diffusion: { noiseScheduler: 'flowmatch', lossType: 'l2', huberC: 0.1, huberSchedule: 'snr', minSnrGamma: null },
  runtime: { mixedPrecision: 'bf16', loraPrecision: 'fp32', savePrecision: 'bf16', quantizeMode: 'none', attentionBackend: 'sdpa', gradientCheckpointing: true, numWorkers: 4, pinMemory: true, prefetchFactor: 2, distributedMode: 'single', numProcesses: 1, distributedArgs: {} },
  sampling: { enabled: false, intervalUnit: 'steps', every: 500, steps: 20, guidanceScale: 4, width: 1024, height: 1024, prompts: [] },
  saving: { saveEverySteps: 250, saveEveryEpochs: 0, maxSavesToKeep: 4, saveState: true, saveStateOnEnd: true, ema: { enabled: false, decay: 0.99 }, metadata: {} },
  rawOverride: { locked: false, format: 'json', content: '' },
});
const syntheticSecret = ['hf', 'supersecret987654321'].join('_');
const sample30Lines = [
  '模型: moss_image_base_bf16.safetensors       | 文本编码器: qwen3.5_9b_bf16.safetensors',
  'VAE: flux2-vae.safetensors                 | 学习率调度: constant / warmup: 0',
  '学习率: 1E-4 / weight_decay: 1e-5          | 优化器: Automagic3 (min_lr: 1e-5, max_lr: 1e-3)',
  '训练分辨率: 1024 / 多分辨率分桶: 开启 / 步长: 16',
  '网络维度 dim: 32 / alpha: 16               | 步数: 4000 / 500 步一轮 (saveEverySteps)',
  '混合精度: bf16 / LoRA 精度: fp32           | 训练文本编码器: 关闭',
  'Latent 缓存: 开启 / 文本编码器缓存: 开启     | Batch Size: 2 / 梯度累积: 1',
  '梯度检查点: 关闭 / 注意力加速: sdpa         | 数据加载线程: 4',
  'EMA: 关闭 / Min-SNR: 关闭                  | 任务名: moss画风lora',
  '未知神秘参数: 999',
  'HF_TOKEN=' + syntheticSecret,
].join('\n');

function createHarness(initialMode: Mode = 'engine', opts?: { locked?: boolean; registry?: OptimizerDescriptor[] }) {
  const catalog: Catalog = {
    albums: [{ id: 'moss-album', name: 'MOSS Album', images: 800, videos: 0, broken: false, review: false, provider: 'stelaxis.dataset-studio' }],
    packs: [mossPack], providers: [{ id: 'colab', name: 'Colab', mount: true, tiers: ['L4', 'A100'] }],
    storage: true, drive: true, workflow: true, comfy: null, engine: true,
  };
  let mode: Mode = initialMode;
  const engineDefaults = baseEngineConfig();
  const scriptDefaults: Data = { schemaVersion: 3, mode: 'script', jobName: 'script_job', rawOverride: { locked: false, format: 'json', content: '' }, scriptMode: { launchCommand: 'python train.py', env: {} } };
  let sheet: Sheet = {
    config: initialMode === 'engine' ? { ...engineDefaults, ...(opts?.locked ? { rawOverride: { locked: true, format: 'json', content: '{}' } } : {}) } : scriptDefaults,
    settings: startSettings(catalog, 'A100'),
  };
  const registry = opts?.registry ?? fallbackOptimizers.map(o => o.id === 'prodigy' ? { ...o, available: false } : o);
  const host = { fetchJson: async (url: string) => url.endsWith('/optimizers') ? { optimizers: registry } : {}, toast: vi.fn(), navigate: vi.fn(), subscribe: () => () => {} } as unknown as Host;
  const form = (): Form => ({
    host, mode, sheet, catalog, defaults: { engine: engineDefaults, script: scriptDefaults, dataset: {} }, disabled: locked(sheet.config),
    change: (fn) => { sheet = fn(sheet); },
    set: (key, next) => {
      if (locked(sheet.config) || get(sheet.config, key) === next) return;
      let cfg = update(sheet.config, key, next);
      if (key === 'scheduler.type' && next === 'constant') cfg = update(update(cfg, 'scheduler.warmupSteps', 0), 'scheduler.warmupRatio', null);
      sheet = { ...sheet, config: cfg };
    },
    options: (next) => { sheet = { ...sheet, settings: { ...sheet.settings, ...next } }; },
  });
  const m = rt.mount(() => (<div><VramBudgetBar form={form()} /><Parameters form={form()} mode={(next: Mode) => { mode = next; }} list={[]} update={() => {}} /></div>) as unknown as VNode);
  return { flush: m.flush, unmount: m.unmount, getSheet: () => sheet, getForm: form };
}

describe('Doc 08 interactive creator workflow, Core tab, 30 optimizers & blocking paths', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('drives 30-line paste -> preview(27+3+issues+secret-block) -> apply -> live edits -> 3s undo -> resolution/bucketing', () => {
    vi.useFakeTimers();
    const h = createHarness();
    const originalEvidence={proofId:'receipt-before-paste',modelPackId:'moss_image',sha256:'a'.repeat(64),variant:'base',derivative:'original',source:'fixture'};
    const prior={evidence:originalEvidence,assets:{transformer:'original.safetensors'},modelComponents:{transformer:{filename:'original.safetensors',bytes:64}}};
    Object.assign(h.getSheet().settings,prior);
    let tree = h.flush();
    expect(findAll(tree, f => f.type === 'button' && textOf(f) === '预设')).toHaveLength(1);
    expect(findAll(tree, f => f.type === 'input' && (f.props.type === 'search' || String(f.props.placeholder ?? '').includes('搜索')))).toHaveLength(0);
    expect(textOf(tree)).not.toContain('自动修复');

    const pasteAndPreview = () => {
      fireClick(byBtn(tree, '粘贴导入')); tree = h.flush();
      fireChange(byAria(tree, '训练参数文本', 'textarea'), sample30Lines); tree = h.flush();
      fireClick(byBtn(tree, '预览')); tree = h.flush();
    };
    pasteAndPreview();
    const previewText = textOf(tree);
    for (const expected of ['将更新的参数（27）', '待绑定文件（3）', 'moss_image_base_bf16.safetensors', 'qwen3.5_9b_bf16.safetensors', 'flux2-vae.safetensors', '需要核对的行（2）', '未知神秘参数', '敏感字段']) {
      expect(previewText).toContain(expected);
    }
    expect(previewText).not.toContain(syntheticSecret);
    expect(previewText.indexOf('需要核对的行')).toBeLessThan(previewText.indexOf('将更新的参数'));
    expect(previewText.indexOf('待绑定文件')).toBeLessThan(previewText.indexOf('将更新的参数'));

    fireClick(byBtn(tree, '应用已识别项')); tree = h.flush();
    const coreText = textOf(tree);
    for (const expected of ['共保存 8 份 · 有效批大小 2 · 约合 10 Epoch', '缩放比 α/r = 0.50', '无预热（若需预热选择 constant_with_warmup）', '约省显存 16.6 GB', '预计显存', 'Flow Matching', '已套用']) {
      expect(coreText).toContain(expected);
    }
    expect([byAria(tree, '预热步数', 'input')?.props.disabled, byAria(tree, 'EMA 衰减率', 'input')?.props.disabled, byAria(tree, 'Min-SNR 系数', 'input')?.props.disabled]).toEqual([true, true, true]);
    expect([h.getSheet().config.assets, h.getSheet().settings.pendingAssets?.vae]).toEqual([undefined, 'flux2-vae.safetensors']);
    expect([h.getSheet().settings.evidence,h.getSheet().settings.modelComponents]).toEqual([undefined,undefined]);
    expect(coreText).toContain('待核对');

    fireClick(byBtn(tree, '撤销')); tree = h.flush();
    expect([h.getSheet().config.jobName, h.getSheet().config.steps, h.getSheet().settings.pendingAssets]).toEqual(['initial_job', 2000, undefined]);
    expect(h.getSheet().settings).toMatchObject(prior);
    expect(textOf(tree)).toContain('original.safetensors');
    pasteAndPreview();
    fireClick(byBtn(tree, '应用已识别项')); tree = h.flush();
    expect(byBtn(tree, '撤销')).toBeDefined();
    vi.advanceTimersByTime(3000); tree = h.flush();
    expect(byBtn(tree, '撤销')).toBeUndefined();

    const lrInput = byAria(tree, '主学习率', 'input')!;
    (lrInput.props.onFocus as () => void)();
    fireChange(lrInput, '1E-4'); tree = h.flush();
    expect(textOf(tree)).toContain('= 0.0001');
    fireChange(byAria(tree, '主学习率', 'input'), '1e-bad'); tree = h.flush();
    expect(byAria(tree, '主学习率', 'input')?.props['aria-invalid']).toBe(true);
    expect(findAll(tree, f => f.props.role === 'alert' && textOf(f).includes('格式或范围无效')).length).toBeGreaterThan(0);
    fireClick(byAria(tree, '重置 主学习率', 'button')); tree = h.flush();
    expect(get(h.getSheet().config, 'optimizer.lr')).toBe(1e-4);

    fireChange(byAria(tree, '训练分辨率档位', 'select'), '1280'); tree = h.flush();
    expect([h.getSheet().config.resolution, get(h.getSheet().config, 'bucketing.maxRes')]).toEqual([1280, 1280]);
    expect(get(h.getSheet().config, 'datasets')).toEqual([{ id: 'moss-album', isReg: false, repeats: 1, weight: 1, resolution: [768] }]);
    fireChange(byAria(tree, '训练分辨率档位', 'select'), 'custom'); tree = h.flush();
    fireChange(byAria(tree, '自定义分辨率', 'input'), '896'); tree = h.flush();
    expect([h.getSheet().config.resolution, get(h.getSheet().config, 'bucketing.maxRes')]).toEqual([896, 896]);
    fireClick(byAria(tree, '分辨率分桶', 'button')); tree = h.flush();
    expect(byAria(tree, '分桶步长', 'input')?.props.disabled).toBe(true);
    h.unmount();
  });

  it('shares single config across category tabs, covers all 30 optimizers, piecewise +100, sampler dropdown & conditional disables', async () => {
    const h = createHarness();
    let tree = h.flush();
    await Promise.resolve(); tree = h.flush();

    fireClick(byBtn(tree, '优化与损失')); tree = h.flush();
    const optSelect = byAria(tree, '优化器', 'select')!;
    const options = findAll(optSelect, f => f.type === 'option' && f.props.value !== '' && f.props.value !== '__custom');
    expect(options).toHaveLength(30);
    const prodigyOpt = options.find(o => o.props.value === 'prodigy')!;
    expect([prodigyOpt.props.disabled, textOf(prodigyOpt).includes('缺少 prodigyopt')]).toEqual([true, true]);

    fireChange(optSelect, 'automagic3'); tree = h.flush();
    for (const key of ['minLr', 'maxLr', 'lrBump', 'clipThreshold', 'decayRate', 'beta2', 'polarityHistory', 'useStochasticRounding']) {
      expect(byAria(tree, key), `automagic3 field ${key}`).toBeDefined();
    }
    fireChange(byAria(tree, '优化器', 'select'), 'dadapt_adam'); tree = h.flush();
    expect(textOf(tree)).toContain('1.0');

    fireChange(byAria(tree, '学习率曲线', 'select'), 'constant'); tree = h.flush();
    expect(textOf(tree)).toContain('无预热（若需预热选择 constant_with_warmup）');
    for (const label of ['预热步数', '预热占比', '周期数', '多项式指数', '最低学习率比例', 'Huber 系数', 'Huber 曲线']) {
      expect(byAria(tree, label)?.props.disabled, `${label} disabled`).toBe(true);
    }
    fireChange(byAria(tree, '学习率曲线', 'select'), 'piecewise'); tree = h.flush();
    fireClick(byBtn(tree, '添加一行')); tree = h.flush();
    fireClick(byBtn(tree, '添加一行')); tree = h.flush();
    expect(get(h.getSheet().config, 'scheduler.piecewisePoints')).toEqual([{ step: 0, lrMultiplier: 1 }, { step: 100, lrMultiplier: 1 }]);

    fireClick(byBtn(tree, '网络与数据')); tree = h.flush();
    expect([byAria(tree, '卷积层维度', 'input')?.props.disabled, byAria(tree, '卷积层 Alpha', 'input')?.props.disabled]).toEqual([true, true]);
    fireChange(byAria(tree, '网络结构', 'select'), 'lokr'); tree = h.flush();
    expect(byAria(tree, '分解因子', 'input')?.props.disabled).toBe(false);
    fireChange(byAria(tree, '分解因子', 'input'), '-1'); tree = h.flush();
    expect(get(h.getSheet().config, 'network.factor')).toBe(-1);

    fireClick(byBtn(tree, '采样与保存')); tree = h.flush();
    const samplerSel = byAria(tree, '采样器', 'select')!;
    expect(samplerSel.props.disabled).toBe(true);
    expect(findAll(samplerSel, f => f.type === 'option' && ['euler', 'flowmatch', 'flowmatch_euler'].includes(String(f.props.value)))).toHaveLength(3);
    h.unmount();
  });

  it('keeps pasted filenames as hints when choosing the target model pack, without binding any asset', () => {
    const h = createHarness();
    h.getForm().set('modelPackId', 'krea2');
    let tree = h.flush();
    fireClick(byBtn(tree, '粘贴导入')); tree = h.flush();
    fireChange(byAria(tree, '训练参数文本', 'textarea'), sample30Lines); tree = h.flush();
    fireClick(byBtn(tree, '预览')); tree = h.flush();
    fireClick(byBtn(tree, '应用已识别项')); tree = h.flush();
    fireClick(byAria(tree, '选择模型包与底模')); tree = h.flush();
    fireChange(byAria(tree, '模型包', 'select'), 'moss_image'); tree = h.flush();
    const {config,settings} = h.getSheet();
    expect(config.modelPackId).toBe('moss_image');
    expect(settings.pendingAssets).toEqual({transformer:'moss_image_base_bf16.safetensors',
      text_encoder:'qwen3.5_9b_bf16.safetensors',vae:'flux2-vae.safetensors'});
    expect([config.modelOverridePath,config.assets,settings.assets,settings.evidence,settings.favorite,settings.modelSources])
      .toEqual(['',[],{},undefined,undefined,undefined]);
    expect(textOf(tree)).toContain('待核对');
    fireClick(byBtn(tree,'清除文件提示')); tree = h.flush();
    expect(h.getSheet().settings.pendingAssets).toBeUndefined();
    expect(h.getSheet().config).toBe(config);
    h.unmount();
  });

  it('blocks paste import when rawOverride.locked or mode is script', () => {
    const lockedH = createHarness('engine', { locked: true });
    let tree = lockedH.flush();
    expect([textOf(tree).includes('已锁定源码'), byBtn(tree, '粘贴导入')?.props.disabled]).toEqual([true, true]);
    const directLocked = rt.mount(() => (<PasteParameters form={lockedH.getForm()} optimizerIds={optimizerIds} close={() => {}} />) as unknown as VNode);
    const lTree = directLocked.flush();
    expect([textOf(lTree).includes('源码已锁定'), byBtn(lTree, '预览')?.props.disabled]).toEqual([true, true]);
    directLocked.unmount(); lockedH.unmount();

    const scriptH = createHarness('script');
    tree = scriptH.flush();
    expect(byBtn(tree, '粘贴导入')).toBeUndefined();
    const directScript = rt.mount(() => (<PasteParameters form={scriptH.getForm()} optimizerIds={optimizerIds} close={() => {}} />) as unknown as VNode);
    const sTree = directScript.flush();
    expect([textOf(sTree).includes('仅训练引擎模式'), byBtn(sTree, '预览')?.props.disabled]).toEqual([true, true]);
    directScript.unmount(); scriptH.unmount();
  });
});
