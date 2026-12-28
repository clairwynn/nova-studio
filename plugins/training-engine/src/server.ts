import path from 'node:path';
import { z } from 'zod';
import {
  VALID_GPU_TIERS, defineServerPlugin,
  type PluginContext, type PluginHttpRequest, type PluginRouteDefinition,
} from '@stelaxis/plugin-sdk';
import {
  ConfigFormatError, formatSchema, parseRawConfig, parseTrainConfig, serializeConfig, serializeScriptFile,
  validateTrainConfig,
} from './config/index.js';
import { configTree, count, positive } from './config/fields.js';
import { createTrainingEngine, engineStatus } from './engine.js';
import { ExecutionApprovals, executionReview } from './hooks/hookRunner.js';
import { ModelPackStore, PackError } from './packs/packStore.js';
import { PackIdSchema, parsePackSource } from './packs/packSecurity.js';
import { ENGINE_ID } from './runtime/security.js';
import { ModelReviews } from './runtime/modelReview.js';
import { previewEnvironment } from './scriptMode/envBuilder.js';
import { attachWorkbench } from './config/workbench.js';
import { TemplateStore } from './scriptMode/templateStore.js';

const contextSchema = z.object({
  hardware: z.enum(VALID_GPU_TIERS).optional(),
  availableVramGb: positive.optional(),
  cudaAvailable: z.boolean().optional(),
  batchesPerEpoch: count.min(1).optional(),
  pauseEnabled: z.boolean().optional(),
  relayEnabled: z.boolean().optional(),
  datasetStatus: z.record(z.object({ exists: z.boolean(), validFiles: count.optional() }).strict()).optional(),
}).strict();
const validationInput = configTree.pipe(z.object({ config: z.unknown(), context: contextSchema.optional() }).strict());
const serializeInput = z.object({
  config: z.unknown(), format: formatSchema, target: z.enum(['job', 'script_file']).default('job'),
}).strict();
const rawInput = z.object({ content: z.string(), format: formatSchema }).strict();
const digest = z.string().regex(/^[\da-f]{64}$/);
const approvePack = z.object({
  packId: PackIdSchema, sha256: digest, installationId: z.string().uuid(), accepted: z.literal(true),
}).strict();
const approveCode = z.object({ config: z.unknown(), sha256: digest, accepted: z.literal(true) }).strict();

class RequestError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) { super(message); }
}
function errorResponse(error: unknown) {
  if (error instanceof RequestError || error instanceof PackError) {
    const refs = error instanceof PackError ? error.references : undefined;
    return { status: error.statusCode, body: {
      ok: false, code: error.code, message: error.message,
      ...(refs ? { references: refs.map((ref) => ref.refLabel) } : {}),
    } };
  }
  if (error instanceof z.ZodError) {
    return { status: 400, body: {
      ok: false, code: 'INVALID_INPUT', message: '字段格式无效',
      fields: error.issues.map((i) => i.path.join('.')),
    } };
  }
  if (error instanceof ConfigFormatError) {
    return { status: 400, body: { ok: false, code: 'INVALID_FORMAT', message: error.message, line: error.line } };
  }
  return { status: 500, body: { ok: false, code: 'ENGINE_ERROR', message: '训练引擎操作未完成' } };
}

export function activate(ctx: PluginContext): void {
  if (ctx.pluginId !== ENGINE_ID) throw new Error('引擎插件标识不匹配');
  const packs = new ModelPackStore({
    builtinDir: path.join(ctx.rootDir, 'runtime', 'stelaxis_train', 'model_packs', 'builtin'),
    userDir: path.join(ctx.dataDir, 'model-packs'),
    registry: ctx.registry, events: ctx.events,
  });
  const templates = new TemplateStore(path.join(ctx.dataDir, 'script-templates'));
  const approvals = new ExecutionApprovals();
  const reviews = new ModelReviews(ctx.rootDir,packs,undefined,ctx.settings);
  ctx.subscriptions.push({ dispose: () => reviews.dispose() });
  const engine = createTrainingEngine({ pluginRoot: ctx.rootDir, packs, approvals, reviews });
  ctx.registry.registerTrainingEngine(engine);
  ctx.registerDiagnostic(() => {
    const status = engineStatus(ctx.rootDir);
    return [{
      id: 'runtime', label: '训练器源码', ok: status.runtimePresent,
      detail: status.runtimePresent ? '本地模块齐全，计算环境待检查' : '缺少模块 ' + status.missing.join(', '),
      severity: status.runtimePresent ? 'ok' : 'error',
    }];
  });
  const route = (method: PluginRouteDefinition['method'], endpoint: string, fn: (req: PluginHttpRequest) => unknown) => {
    ctx.registerRoute({ method, path: endpoint, async handler(req) {
      try {
        if (req.signal.aborted) throw new RequestError('CANCELLED', '请求已取消', 409);
        return { body: await fn(req) };
      } catch (error) { return errorResponse(error); }
    } });
  };
  attachWorkbench(ctx, route);
  route('POST', '/models/proof', ({body})=>reviews.describeProof(body));
  route('POST', '/models/inspect', (req) => reviews.inspect(req.body,req.signal));
  route('POST', '/models/confirm', (req) => reviews.confirm(req.body,req.signal));
  route('GET', '/version', () => engineStatus(ctx.rootDir));
  route('GET', '/model-packs', async () => ({ packs: await engine.listModelPacks() }));
  route('POST', '/model-packs/import', async ({ body }) => ({ pack: await engine.importModelPack(parsePackSource(body)) }));
  route('GET', '/model-packs/check-updates', async () => ({ updates: await engine.checkModelPackUpdates() }));
  route('GET', '/model-packs/:id/review', ({ params }) => packs.reviewModelPack(PackIdSchema.parse(params.id)));
  route('POST', '/model-packs/confirm', ({ body }) => packs.confirmModelPack(approvePack.parse(body)));
  route('DELETE', '/model-packs/:id', async ({ params }) => {
    if (!await engine.deleteModelPack(PackIdSchema.parse(params.id))) throw new RequestError('PACK_NOT_FOUND', '模型包不存在', 404);
    return { ok: true };
  });
  route('GET', '/script-templates', () => ({ templates: templates.list() }));
  route('POST', '/script-templates', ({ body }) => ({ template: templates.save(body) }));
  route('DELETE', '/script-templates/:id', ({ params }) => {
    if (!templates.remove(PackIdSchema.parse(params.id))) throw new RequestError('TEMPLATE_NOT_FOUND', '模板不存在', 404);
    return { ok: true };
  });
  route('POST', '/script-env-preview', ({ body }) => {
    const request = z.object({ config: z.unknown() }).strict().parse(body);
    const config = parseTrainConfig(request.config);
    if (config.mode !== 'script') throw new RequestError('SCRIPT_REQUIRED', '需要自定义脚本配置');
    return { env: previewEnvironment(config) };
  });
  route('POST', '/serialize', ({ body }) => {
    const { config, format, target } = serializeInput.parse(body);
    const parsed = parseTrainConfig(config);
    if (target === 'script_file' && parsed.mode !== 'script') throw new RequestError('SCRIPT_REQUIRED', '需要自定义脚本配置');
    const content = target === 'script_file' && parsed.mode === 'script'
      ? serializeScriptFile(parsed, format) : serializeConfig(parsed, format);
    return { format, content };
  });
  route('POST', '/parse-raw', ({ body }) => {
    const { content, format } = rawInput.parse(body);
    return { config: parseRawConfig(content, format) };
  });
  const validate = async ({ body }: PluginHttpRequest) => {
    const { config, context } = validationInput.parse(body);
    const available = await engine.listModelPacks();
    const initial = validateTrainConfig(config, context);
    if (!initial.config) return initial;
    const id = initial.config.mode === 'engine' ? initial.config.modelPackId : undefined;
    const result = validateTrainConfig(config, {
      ...context, installedPackIds: available.map((pack) => pack.id), modelPack: available.find((p) => p.id === id),
    });
    return { ...result, ...(result.config ? { executionReview: executionReview(result.config) } : {}) };
  };
  route('POST', '/validate', validate);
  route('POST', '/estimate', validate);
  route('POST', '/execution-confirm', ({ body }) => {
    const input = approveCode.parse(body);
    const result = validateTrainConfig(input.config);
    if (!result.config) throw new RequestError('INVALID_CONFIG', '训练参数无效');
    try { return approvals.confirm(result.config, input.sha256); }
    catch { throw new RequestError('APPROVAL_CHANGED', '需要重新核对可执行内容', 409); }
  });
}

export default defineServerPlugin({ activate });
