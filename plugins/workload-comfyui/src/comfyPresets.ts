import fs from 'node:fs';
import path from 'node:path';
import { ModelAssetSourceSchema, VALID_GPU_TIERS, type GpuTier, type ModelAssetSource } from '@stelaxis/plugin-sdk';
import {
  buildRemoteLoraPath, readJsonStrictUtf8, validateGitRef, validateHttpsRepoUrl,
  validateIdempotencyKey, validateSafeNodeDirName, writeJsonAtomicUtf8,
} from './helpers.js';
import { DEFAULT_COMFY_PORT, validateForwardPort } from './portProbe.js';
import { parseComfyLinkedSelection } from './comfySelections.js';
import type { ComfyLinkedSelection } from './comfySelectionTypes.js';
import { parseComfyFallbackTiers } from './fallbackTiers.js';

export interface SchemaIssue { path: (string | number)[]; message: string; }
export type SchemaParseResult<T> = { success: true; data: T } | { success: false; error: { issues: SchemaIssue[]; message: string } };
export interface ComfyCustomNodeSpec { name: string; repoUrl: string; ref: string; installRequirements?: boolean; }
export interface ComfyPreset {
  id: string; name: string; description: string; isBuiltin: boolean; recommendedHardware: GpuTier;
  comfyRef?: string; customNodes: ComfyCustomNodeSpec[]; recommendedCloudAssets?: ModelAssetSource[]; extraPipPackages?: string[];
}
export interface ComfyLaunchRequest extends ComfyLinkedSelection {
  providerId?: string; hardware: GpuTier; fallbackTiers?: GpuTier[]; reuseSession?: string; requireVisibleSession?: boolean; presetId: string; localPort: number;
  customNodes?: ComfyCustomNodeSpec[]; syncWorkflows?: boolean | string[]; syncLocalLoras?: string[]; syncLoras?: string[];
  cloudModelAssets?: ModelAssetSource[]; preferMirror?: boolean; useRemoteCache?: boolean; minVramMib?: number; minBalanceCu?: number; idleTimeoutSec?: number|null; maxSpendCu?: number|null; autoStopMin?: number | null; useDrive?: boolean; driveSubdir?: string; idempotencyKey?: string;
}

const PRESET_ID_RE = /^[a-z0-9][a-z0-9._-]{1,47}$/;
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const PIP_SPEC_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:==[A-Za-z0-9._+-]{1,32})?$/;
const GPU_TIER_SET: ReadonlySet<string> = new Set(VALID_GPU_TIERS);

export const BUILTIN_COMFY_PRESETS: readonly ComfyPreset[] = Object.freeze([
  {
    id: 'standard-image', name: '标准图像版', isBuiltin: true, recommendedHardware: 'L4',
    description: '包含 ComfyUI 与 ComfyUI-Manager，适用于使用基础节点的图像工作流',
    customNodes: [
      { name: 'ComfyUI-Manager', repoUrl: 'https://github.com/ltdrdata/ComfyUI-Manager.git', ref: 'main', installRequirements: true },
    ],
  },
  {
    // The original preset ID is part of saved environment snapshots.
    id: 'flux-anima', name: '扩展图像版', isBuiltin: true, recommendedHardware: 'L4',
    description: '增加 GGUF 与常用图像处理节点，模型文件另选',
    customNodes: [
      { name: 'ComfyUI-Manager', repoUrl: 'https://github.com/ltdrdata/ComfyUI-Manager.git', ref: 'main', installRequirements: true },
      { name: 'ComfyUI-GGUF', repoUrl: 'https://github.com/city96/ComfyUI-GGUF.git', ref: 'main', installRequirements: true },
      { name: 'ComfyUI_essentials', repoUrl: 'https://github.com/cubiq/ComfyUI_essentials.git', ref: 'main', installRequirements: true },
    ],
  },
  {
    id: 'custom', name: '自定义节点清单', isBuiltin: true, recommendedHardware: 'L4',
    description: '仅部署 ComfyUI，可编辑或导入 JSON 自定义节点清单',
    customNodes: [],
  },
]);
export const BUILTIN_PRESET_IDS: ReadonlySet<string> = new Set(BUILTIN_COMFY_PRESETS.map((p) => p.id));

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const fail = <T>(issues: SchemaIssue[]): SchemaParseResult<T> => ({ success: false, error: { issues, message: issues[0]?.message ?? '参数校验失败' } });

function optStr(obj: Record<string, unknown>, key: string, maxLen: number, issues: SchemaIssue[], rejectCtrl = false): string | undefined {
  const v = obj[key];
  if (v === undefined || v === '') return undefined;
  if (typeof v !== 'string' || v.trim().length > maxLen || (rejectCtrl && /[\x00-\x1f\x7f]/.test(v))) {
    issues.push({ path: [key], message: `${key} 须为不超过 ${maxLen} 字符的有效字符串` });
    return undefined;
  }
  return v.trim();
}

function parseCustomNodes(raw: unknown, fp: (string | number)[], issues: SchemaIssue[]): ComfyCustomNodeSpec[] {
  if (!Array.isArray(raw) || raw.length > 30) { issues.push({ path: fp, message: 'customNodes 须为不超过 30 项的数组' }); return []; }
  const seen = new Set<string>();
  const out: ComfyCustomNodeSpec[] = [];
  for (let i = 0; i < raw.length; i++) {
    const it = raw[i];
    const base = [...fp, i];
    if (!isRecord(it) || typeof it.name !== 'string' || typeof it.repoUrl !== 'string' || typeof it.ref !== 'string') {
      issues.push({ path: base, message: '节点须含字符串类型的 name、repoUrl 与 ref' }); continue;
    }
    if (it.installRequirements !== undefined && typeof it.installRequirements !== 'boolean') {
      issues.push({ path: [...base, 'installRequirements'], message: 'installRequirements 须为布尔值' }); continue;
    }
    try {
      const name = validateSafeNodeDirName(it.name);
      const repoUrl = validateHttpsRepoUrl(it.repoUrl);
      const ref = validateGitRef(it.ref);
      if (seen.has(name.toLowerCase())) { issues.push({ path: [...base, 'name'], message: `重复的节点名：${name}` }); continue; }
      seen.add(name.toLowerCase());
      out.push({ name, repoUrl, ref, installRequirements: it.installRequirements ?? true });
    } catch (e) { issues.push({ path: base, message: errMsg(e) }); }
  }
  return out;
}

function parseCloudAssets(raw: unknown, fp: (string | number)[], issues: SchemaIssue[]): ModelAssetSource[] {
  if (!Array.isArray(raw) || raw.length > 16) { issues.push({ path: fp, message: 'cloudModelAssets 须为不超过 16 项的数组' }); return []; }
  const out: ModelAssetSource[] = [];
  for (let i = 0; i < raw.length; i++) {
    const res = ModelAssetSourceSchema.safeParse(raw[i]);
    if (!res.success) { issues.push({ path: [...fp, i], message: res.error.issues[0]?.message ?? '无效的模型资产' }); continue; }
    if (res.data.sourceType === 'direct_url') {
      try { validateHttpsRepoUrl(res.data.repoOrUrl, { allowQuery: true }); } catch (e) {
        issues.push({ path: [...fp, i, 'repoOrUrl'], message: errMsg(e) }); continue;
      }
    }
    out.push(res.data);
  }
  return out;
}

function parseRelPaths(raw: unknown, fp: (string | number)[], ext: '.json' | '.safetensors', issues: SchemaIssue[]): string[] {
  if (!Array.isArray(raw)) { issues.push({ path: fp, message: `${String(fp[0])} 须为字符串数组` }); return []; }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const val = raw[i];
    if (typeof val !== 'string' || !val.trim() || val.length > 260 || !val.toLowerCase().endsWith(ext)) {
      issues.push({ path: [...fp, i], message: `路径须为非空 ${ext} 文件：${String(val)}` }); continue;
    }
    try { buildRemoteLoraPath(val); out.push(val); } catch (e) { issues.push({ path: [...fp, i], message: errMsg(e) }); }
  }
  return out;
}

export const ComfyPresetSchema = {
  safeParse(input: unknown): SchemaParseResult<ComfyPreset> {
    if (!isRecord(input)) return fail([{ path: [], message: '预设对象格式无效' }]);
    const issues: SchemaIssue[] = [];
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!PRESET_ID_RE.test(id) || FORBIDDEN_IDS.has(id)) issues.push({ path: ['id'], message: '预设 ID 须为 2~48 位小写字母、数字与 . _ -' });
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 40) issues.push({ path: ['name'], message: '预设名称须为 1~40 字符' });
    const description = input.description === undefined ? '' : (optStr(input, 'description', 200, issues) ?? '');
    const hw = input.recommendedHardware === undefined ? 'L4' : input.recommendedHardware;
    if (typeof hw !== 'string' || !GPU_TIER_SET.has(hw)) issues.push({ path: ['recommendedHardware'], message: '无效的默认显卡规格' });
    let comfyRef: string | undefined;
    const rawRef = optStr(input, 'comfyRef', 128, issues);
    if (rawRef) { try { comfyRef = validateGitRef(rawRef); } catch (e) { issues.push({ path: ['comfyRef'], message: errMsg(e) }); } }
    const customNodes = parseCustomNodes(input.customNodes ?? [], ['customNodes'], issues);
    const recommendedCloudAssets = input.recommendedCloudAssets === undefined ? undefined : parseCloudAssets(input.recommendedCloudAssets, ['recommendedCloudAssets'], issues);
    let extraPipPackages: string[] | undefined;
    if (input.extraPipPackages !== undefined) {
      if (!Array.isArray(input.extraPipPackages) || input.extraPipPackages.length > 20) issues.push({ path: ['extraPipPackages'], message: 'extraPipPackages 须为不超过 20 项的数组' });
      else {
        extraPipPackages = [];
        for (let i = 0; i < input.extraPipPackages.length; i++) {
          const pkg = input.extraPipPackages[i];
          if (typeof pkg !== 'string' || !PIP_SPEC_RE.test(pkg.trim())) issues.push({ path: ['extraPipPackages', i], message: `非法 pip 包：${String(pkg)}` });
          else extraPipPackages.push(pkg.trim());
        }
      }
    }
    if (issues.length > 0) return fail(issues);
    return {
      success: true,
      data: {
        id, name, description, isBuiltin: Boolean(input.isBuiltin), recommendedHardware: hw as GpuTier,
        ...(comfyRef ? { comfyRef } : {}), customNodes,
        ...(recommendedCloudAssets ? { recommendedCloudAssets } : {}), ...(extraPipPackages ? { extraPipPackages } : {}),
      },
    };
  },
  parse(input: unknown): ComfyPreset { const r = this.safeParse(input); if (!r.success) throw new Error(r.error.message); return r.data; },
};

export const ComfyLaunchRequestSchema = {
  safeParse(input: unknown): SchemaParseResult<ComfyLaunchRequest> {
    if (!isRecord(input)) return fail([{ path: [], message: '启动请求必须为 JSON 对象' }]);
    const issues: SchemaIssue[] = [];
    const providerId = optStr(input, 'providerId', 80, issues, true);
    const hw = input.hardware === undefined ? 'L4' : input.hardware;
    if (typeof hw !== 'string' || !GPU_TIER_SET.has(hw)) issues.push({ path: ['hardware'], message: `不支持的显卡规格：${String(hw)}` });
    const reuseSession = optStr(input, 'reuseSession', 128, issues, true);
    const requireVisibleSession = input.requireVisibleSession === true;
    const presetId = input.presetId === undefined ? 'standard-image' : typeof input.presetId === 'string' ? input.presetId.trim() : '';
    if (!PRESET_ID_RE.test(presetId) || FORBIDDEN_IDS.has(presetId)) issues.push({ path: ['presetId'], message: '无效的预设 ID' });
    const portOkType = input.localPort === undefined || typeof input.localPort === 'number' || (typeof input.localPort === 'string' && /^\d+$/.test(input.localPort.trim()));
    const localPort = input.localPort === undefined ? DEFAULT_COMFY_PORT : portOkType ? Number(input.localPort) : -1;
    const portRes = validateForwardPort(localPort);
    if (!portRes.ok) issues.push({ path: ['localPort'], message: portRes.error ?? '本地端口无效' });
    const customNodes = input.customNodes === undefined ? undefined : parseCustomNodes(input.customNodes, ['customNodes'], issues);
    const syncWorkflows = input.syncWorkflows === undefined ? undefined : typeof input.syncWorkflows === 'boolean' ? input.syncWorkflows : parseRelPaths(input.syncWorkflows, ['syncWorkflows'], '.json', issues);
    const syncLocalLoras = input.syncLocalLoras === undefined ? undefined : parseRelPaths(input.syncLocalLoras, ['syncLocalLoras'], '.safetensors', issues);
    const syncLoras = input.syncLoras === undefined ? undefined : parseRelPaths(input.syncLoras, ['syncLoras'], '.safetensors', issues);
    const cloudModelAssets = input.cloudModelAssets === undefined ? undefined : parseCloudAssets(input.cloudModelAssets, ['cloudModelAssets'], issues);
    const readLimit=(key:string,min:number,max:number,integer=false)=>{
      const value=input[key];
      if(value===undefined||value===null)return value;
      if(typeof value!=='number'||!Number.isFinite(value)||value<min||value>max||integer&&!Number.isInteger(value)){
        issues.push({path:[key],message:key+' 超出有效范围'});
        return undefined;
      }
      return value;
    };
    const minVramMib=readLimit('minVramMib',0,200000,true)??undefined;
    const fallbackTiers = parseComfyFallbackTiers(input.fallbackTiers, hw, minVramMib, issues);
    const minBalanceCu=readLimit('minBalanceCu',0,10000)??undefined;
    const idleTimeoutSec=readLimit('idleTimeoutSec',300,43200,true);
    const maxSpendCu=readLimit('maxSpendCu',.1,10000);
    for(const key of ['preferMirror','useRemoteCache'])
      if(input[key]!==undefined&&typeof input[key]!=='boolean')issues.push({path:[key],message:key+' 须为布尔值'});
    let autoStopMin: number | null | undefined;
    if (input.autoStopMin !== undefined) {
      if (input.autoStopMin === null) autoStopMin = null;
      else if (typeof input.autoStopMin !== 'number' || !Number.isInteger(input.autoStopMin) || input.autoStopMin < 10 || input.autoStopMin > 1440) issues.push({ path: ['autoStopMin'], message: 'autoStopMin 须为 10~1440 整数或 null' });
      else autoStopMin = input.autoStopMin;
    }
    if (input.useDrive !== undefined && typeof input.useDrive !== 'boolean') issues.push({ path: ['useDrive'], message: 'useDrive 必须为布尔值' });
    const driveSubdir = optStr(input, 'driveSubdir', 64, issues, true);
    let idempotencyKey: string | undefined;
    const selection = parseComfyLinkedSelection(input);
    if (!selection.ok) return fail([{ path: ['selection'], message: selection.error }]);
    const rawKey = optStr(input, 'idempotencyKey', 64, issues, true);
    if (rawKey) { try { idempotencyKey = validateIdempotencyKey(rawKey); } catch (e) { issues.push({ path: ['idempotencyKey'], message: errMsg(e) }); } }
    if (issues.length > 0) return fail(issues);
    return {
      success: true,
      data: {
        ...selection.selection, providerId, hardware: hw as GpuTier, ...(fallbackTiers?.length ? { fallbackTiers } : {}), reuseSession, ...(requireVisibleSession ? { requireVisibleSession } : {}), presetId, localPort, customNodes, syncWorkflows,
        syncLocalLoras, syncLoras, cloudModelAssets,
        preferMirror: typeof input.preferMirror === 'boolean' ? input.preferMirror : undefined,
        useRemoteCache: typeof input.useRemoteCache === 'boolean' ? input.useRemoteCache : undefined,
        minVramMib,minBalanceCu,idleTimeoutSec,maxSpendCu,autoStopMin, useDrive: typeof input.useDrive === 'boolean' ? input.useDrive : false, driveSubdir, idempotencyKey,
      },
    };
  },
  parse(input: unknown): ComfyLaunchRequest { const r = this.safeParse(input); if (!r.success) throw new Error(r.error.message); return r.data; },
};

const clonePreset = (p: ComfyPreset): ComfyPreset => ({
  ...p, customNodes: p.customNodes.map((n) => ({ ...n })),
  recommendedCloudAssets: p.recommendedCloudAssets?.map((a) => ({ ...a })),
  extraPipPackages: p.extraPipPackages ? [...p.extraPipPackages] : undefined,
});

export class ComfyPresetStore {
  private readonly filePath: string;
  constructor(dataDir: string) { this.filePath = path.join(dataDir, 'comfy-presets.json'); }
  private readCustom(): ComfyPreset[] {
    if (!fs.existsSync(this.filePath)) return [];
    try {
      const raw = readJsonStrictUtf8(this.filePath);
      if (!Array.isArray(raw)) return [];
      return raw.flatMap((it) => {
        const r = ComfyPresetSchema.safeParse(it);
        return r.success && !BUILTIN_PRESET_IDS.has(r.data.id) ? [{ ...r.data, isBuiltin: false }] : [];
      });
    } catch { return []; }
  }
  list(): ComfyPreset[] { return [...BUILTIN_COMFY_PRESETS.map(clonePreset), ...this.readCustom().map(clonePreset)]; }
  get(id: string): ComfyPreset | null { return this.list().find((p) => p.id === id) ?? null; }
  saveCustom(input: unknown): { ok: true; preset: ComfyPreset; presets: ComfyPreset[] } | { ok: false; status: number; error: string } {
    const parsed = ComfyPresetSchema.safeParse(input);
    if (!parsed.success) return { ok: false, status: 400, error: parsed.error.message };
    if (BUILTIN_PRESET_IDS.has(parsed.data.id)) return { ok: false, status: 400, error: `不允许修改或覆盖内置预设：${parsed.data.id}` };
    const preset: ComfyPreset = { ...parsed.data, isBuiltin: false };
    writeJsonAtomicUtf8(this.filePath, [...this.readCustom().filter((p) => p.id !== preset.id), preset]);
    return { ok: true, preset: clonePreset(preset), presets: this.list() };
  }
  deleteCustom(id: string): { ok: true; id: string; presets: ComfyPreset[] } | { ok: false; status: number; error: string } {
    const trimmed = id.trim();
    if (BUILTIN_PRESET_IDS.has(trimmed)) return { ok: false, status: 400, error: `内置预设不允许删除：${trimmed}` };
    const existing = this.readCustom();
    const next = existing.filter((p) => p.id !== trimmed);
    if (next.length === existing.length) return { ok: false, status: 404, error: `找不到自定义预设：${trimmed}` };
    writeJsonAtomicUtf8(this.filePath, next);
    return { ok: true, id: trimmed, presets: this.list() };
  }
}
