import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BUILTIN_SCRIPT_TEMPLATES,
  BUILTIN_TEMPLATE_IDS,
  type CustomScriptTemplate,
} from './builtinTemplates.js';
import { isSafeCustomRegexPattern } from './protocol.js';

export { BUILTIN_SCRIPT_TEMPLATES, BUILTIN_TEMPLATE_IDS, type CustomScriptTemplate };

export type TemplateValidationResult =
  | { ok: true; data: CustomScriptTemplate }
  | { ok: false; error: string };

export interface TemplateStore {
  list(): CustomScriptTemplate[];
  get(id: string): CustomScriptTemplate | null;
  save(input: unknown): CustomScriptTemplate;
  remove(id: string): boolean;
}

export type TemplateStoreErrorCode =
  | 'INVALID_TEMPLATE'
  | 'BUILTIN_CONFLICT'
  | 'BUILTIN_PROTECTED'
  | 'UNSAFE_REGEX';

export class TemplateStoreError extends Error {
  readonly code: TemplateStoreErrorCode;
  readonly status: number;

  constructor(code: TemplateStoreErrorCode, status: number, message: string) {
    super(message);
    this.name = 'TemplateStoreError';
    this.code = code;
    this.status = status;
  }
}

const TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/;
const MAX_INSTALL_SCRIPT_LEN = 16_384;
const MAX_LAUNCH_COMMAND_LEN = 32_768;

function cloneTemplate(tpl: CustomScriptTemplate): CustomScriptTemplate {
  return { ...tpl, notes: [...tpl.notes] };
}

export function atomicWriteJson(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const suffix = crypto.randomBytes(4).toString('hex');
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${suffix}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function validateCustomTemplate(input: unknown): TemplateValidationResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: '模板载荷必须为 JSON 对象' };
  }
  const rec = input as Record<string, unknown>;
  const id = typeof rec.id === 'string' ? rec.id.trim() : '';
  if (!TEMPLATE_ID_RE.test(id)) {
    return { ok: false, error: '模板 ID 必须为 2~64 位小写字母、数字、点、下划线或连字符' };
  }
  const name = typeof rec.name === 'string' ? rec.name.trim() : '';
  if (!name || name.length > 80) {
    return { ok: false, error: '模板名称不能为空且长度不得超过 80 字符' };
  }
  const framework = typeof rec.framework === 'string' ? rec.framework.trim() : '';
  if (!framework || framework.length > 40) {
    return { ok: false, error: '模板框架标识不能为空且长度不得超过 40 字符' };
  }
  const description = typeof rec.description === 'string' ? rec.description.trim() : '';
  if (description.length > 400) {
    return { ok: false, error: '模板描述长度不得超过 400 字符' };
  }
  const installScript = typeof rec.installScript === 'string' ? rec.installScript.trim() : '';
  if (!installScript || installScript.length > MAX_INSTALL_SCRIPT_LEN || installScript.includes('\0')) {
    return { ok: false, error: '安装脚本不能为空、不得含空字节且不得超过 16384 字符' };
  }
  const launchCommand = typeof rec.launchCommand === 'string' ? rec.launchCommand.trim() : '';
  if (!launchCommand || launchCommand.length > MAX_LAUNCH_COMMAND_LEN || launchCommand.includes('\0')) {
    return { ok: false, error: '启动命令不能为空、不得含空字节且不得超过 32768 字符' };
  }
  const recommendedGpu =
    typeof rec.recommendedGpu === 'string' && rec.recommendedGpu.trim() ? rec.recommendedGpu.trim() : 'L4';
  if (recommendedGpu.length > 32) {
    return { ok: false, error: '推荐 GPU 标识长度不得超过 32 字符' };
  }
  let stepRegex: string | undefined;
  if (rec.stepRegex !== undefined && rec.stepRegex !== '') {
    if (typeof rec.stepRegex !== 'string' || !isSafeCustomRegexPattern(rec.stepRegex)) {
      return { ok: false, error: 'stepRegex 存在非法语法或 ReDoS 风险，已被安全校验拒绝' };
    }
    stepRegex = rec.stepRegex;
  }
  let lossRegex: string | undefined;
  if (rec.lossRegex !== undefined && rec.lossRegex !== '') {
    if (typeof rec.lossRegex !== 'string' || !isSafeCustomRegexPattern(rec.lossRegex)) {
      return { ok: false, error: 'lossRegex 存在非法语法或 ReDoS 风险，已被安全校验拒绝' };
    }
    lossRegex = rec.lossRegex;
  }
  const notes: string[] = [];
  if (rec.notes !== undefined) {
    if (!Array.isArray(rec.notes) || rec.notes.length > 10) {
      return { ok: false, error: 'notes 必须为不超过 10 条的字符串数组' };
    }
    for (const item of rec.notes) {
      if (typeof item !== 'string' || item.length > 240) {
        return { ok: false, error: 'notes 每条须为不超过 240 字符的字符串' };
      }
      notes.push(item);
    }
  }
  let isSimulation: boolean | undefined;
  if (rec.isSimulation !== undefined) {
    if (typeof rec.isSimulation !== 'boolean') {
      return { ok: false, error: 'isSimulation 必须为布尔值' };
    }
    isSimulation = rec.isSimulation;
  }
  let supportsOneStepSmoke = false;
  if (rec.supportsOneStepSmoke !== undefined) {
    if (typeof rec.supportsOneStepSmoke !== 'boolean') {
      return { ok: false, error: 'supportsOneStepSmoke 必须为布尔值' };
    }
    supportsOneStepSmoke = rec.supportsOneStepSmoke;
  }
  let smokeCommand: string | undefined;
  if (rec.smokeCommand !== undefined) {
    if (typeof rec.smokeCommand !== 'string' || rec.smokeCommand.length > MAX_LAUNCH_COMMAND_LEN || rec.smokeCommand.includes('\0')) {
      return { ok: false, error: 'smokeCommand 必须为字符串、不得含空字节且不得超过 32768 字符' };
    }
    const trimmedSmoke = rec.smokeCommand.trim();
    if (trimmedSmoke) smokeCommand = trimmedSmoke;
  }
  if (supportsOneStepSmoke && !smokeCommand) {
    return { ok: false, error: '启用 supportsOneStepSmoke 时必须提供非空受控 smokeCommand' };
  }
  if (isSimulation === true && supportsOneStepSmoke) {
    return { ok: false, error: '模拟调试模板（isSimulation=true）不支持声明受控 1 步训练冒烟' };
  }
  const data: CustomScriptTemplate = {
    id,
    name,
    framework,
    description,
    isBuiltin: false,
    supportsOneStepSmoke,
    installScript,
    launchCommand,
    recommendedGpu,
    notes,
  };
  if (isSimulation !== undefined) data.isSimulation = isSimulation;
  if (smokeCommand !== undefined) data.smokeCommand = smokeCommand;
  if (stepRegex !== undefined) data.stepRegex = stepRegex;
  if (lossRegex !== undefined) data.lossRegex = lossRegex;
  return { ok: true, data };
}

export function createTemplateStore(dataDir: string): TemplateStore {
  const templatesFile = path.join(dataDir, 'templates.json');

  const loadCustom = (): CustomScriptTemplate[] => {
    if (!fs.existsSync(templatesFile)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(templatesFile, 'utf8')) as unknown;
      if (!Array.isArray(raw)) return [];
      const out: CustomScriptTemplate[] = [];
      for (const entry of raw) {
        const checked = validateCustomTemplate(entry);
        if (checked.ok && !BUILTIN_TEMPLATE_IDS.has(checked.data.id)) {
          out.push(checked.data);
        }
      }
      return out;
    } catch {
      return [];
    }
  };

  return {
    list: () => [...BUILTIN_SCRIPT_TEMPLATES.map(cloneTemplate), ...loadCustom().map(cloneTemplate)],
    get: (id) => {
      const builtin = BUILTIN_SCRIPT_TEMPLATES.find((t) => t.id === id);
      if (builtin) return cloneTemplate(builtin);
      const custom = loadCustom().find((t) => t.id === id);
      return custom ? cloneTemplate(custom) : null;
    },
    save: (input) => {
      const checked = validateCustomTemplate(input);
      if (!checked.ok) {
        const isRegexErr = checked.error.includes('ReDoS');
        throw new TemplateStoreError(isRegexErr ? 'UNSAFE_REGEX' : 'INVALID_TEMPLATE', 400, checked.error);
      }
      if (BUILTIN_TEMPLATE_IDS.has(checked.data.id)) {
        throw new TemplateStoreError(
          'BUILTIN_CONFLICT',
          409,
          `模板 ID "${checked.data.id}" 为官方内置模板保留 ID，禁止覆盖`,
        );
      }
      const next = loadCustom().filter((t) => t.id !== checked.data.id);
      next.push(checked.data);
      atomicWriteJson(templatesFile, next);
      return cloneTemplate(checked.data);
    },
    remove: (id) => {
      if (BUILTIN_TEMPLATE_IDS.has(id)) {
        throw new TemplateStoreError('BUILTIN_PROTECTED', 403, `内置标准模板 "${id}" 不允许删除`);
      }
      const prev = loadCustom();
      const next = prev.filter((t) => t.id !== id);
      if (next.length === prev.length) return false;
      atomicWriteJson(templatesFile, next);
      return true;
    },
  };
}
