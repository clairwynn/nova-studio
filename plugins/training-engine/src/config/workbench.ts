import { randomUUID } from 'node:crypto';
import type { PluginContext, PluginHttpRequest, PluginRouteDefinition } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import { configTree, formatSchema } from './fields.js';
import { ConfigFormatError, parseRawConfig } from './rawCodec.js';
import { parseTrainConfig, DatasetItemConfigSchema, StelaxisTrainConfigSchema } from './schema.js';
import { lockRawConfig, unlockRawConfig } from './serializers.js';
import {
  applyFullTrainPreset, applyParamGroupPreset, createFullTrainPreset, createParamGroupPreset,
  FullTrainPresetSchema, ParamGroupPresetSchema,
} from './paramGroups.js';
import { BUILTIN_TEMPLATES } from '../scriptMode/builtinTemplates.js';
import { PackError } from '../packs/packSecurity.js';

type Route = (method: PluginRouteDefinition['method'], path: string, fn: (r: PluginHttpRequest) => unknown) => void;
const sheet = z.object({ config: z.record(z.unknown()), settings: z.record(z.unknown()) }).strict();
const draft = configTree.pipe(z.object({
  updatedAt: z.number().int().safe().positive(), mode: z.enum(['engine','script']),
  engine: sheet, script: sheet,
}).strict().refine((d) => d.engine.config.mode === 'engine' && d.script.config.mode === 'script'));
const entry = z.union([FullTrainPresetSchema, ParamGroupPresetSchema]);
const shelf = z.array(entry);
const slot = 'training-workbench-3';
const presetsSlot = 'training-presets-3';
const presetId = z.string().trim().min(1).max(128);
const source = z.object({ config: z.unknown(), content: z.string(), format: formatSchema, unlock: z.boolean().optional() }).strict();
const add = z.object({
  config: z.unknown(), name: z.string().trim().min(1).max(48),
  group: z.enum(['basic','network_data','optim_loss','memory_speed','sample_save','hooks']).optional(),
  hardware: z.string().max(48).optional(),
  replaceId: presetId.optional(),
}).strict();
const update = z.object({
  name: z.string().trim().min(1).max(48).optional(),
  config: z.unknown().optional(),
  hardware: z.string().max(48).optional(),
}).strict().refine(
  (data) => data.name !== undefined || data.config !== undefined || data.hardware !== undefined,
  '缺少需要更新的预设字段',
);

export function attachWorkbench(ctx: PluginContext, route: Route) {
  const settings = ctx.settings;
  const read = () => draft.nullable().parse(settings.get(slot, null));
  const presets = () => shelf.parse(settings.get(presetsSlot, []));
  const save = (list: z.infer<typeof shelf>) => {
    settings.set(presetsSlot, shelf.parse(list), { secret: true });
    return { presets: list };
  };
  route('GET', '/workbench', () => {
    let scope = settings.get<string>('workbench-id','');
    if (!scope) {
      scope = randomUUID();
      settings.set('workbench-id', scope);
    }
    const { id: _id, ...dataset } = DatasetItemConfigSchema.parse({ id: 'sample' });
    return { scope, draft: read(), presets: presets(), defaults: {
      engine: parseTrainConfig({ mode:'engine', modelPackId:'krea2' }),
      script: parseTrainConfig({ mode:'script', scriptMode: BUILTIN_TEMPLATES[0]!.scriptMode }), dataset,
    } };
  });
  route('POST', '/workbench', ({ body }) => {
    const next = draft.parse(body);
    const current = read();
    if (current && current.updatedAt >= next.updatedAt) return { updatedAt: current.updatedAt, saved: false };
    settings.set(slot, next, { secret: true });
    return { updatedAt: next.updatedAt, saved: true };
  });
  route('POST', '/workbench/source', ({ body }) => {
    const req = source.parse(body);
    try {
      parseRawConfig(req.content, req.format);
      const form = z.record(z.unknown()).parse(req.config);
      const current = StelaxisTrainConfigSchema.parse({ ...form, rawOverride: {
        locked: true, content: req.content, format: req.format,
      } });
      return { ok:true, config: req.unlock ? unlockRawConfig(current) : lockRawConfig(current, req.content, req.format) };
    } catch (error) {
      if (error instanceof ConfigFormatError) return { ok:false, error:error.message, line:error.line };
      if (error instanceof z.ZodError) return { ok:false,
        error: (error.issues[0]?.path.join('.') || '配置') + ' 字段无效，请核对内容' };
      throw error;
    }
  });
  route('POST', '/presets', ({ body }) => {
    const req = add.parse(body), cfg = parseTrainConfig(req.config);
    const list = presets(), now = Date.now();
    if (req.replaceId !== undefined) {
      const idx = list.findIndex((p) => p.id === req.replaceId);
      if (idx < 0) throw new PackError('PRESET_NOT_FOUND', '预设不存在', 404);
      const existing = list[idx]!;
      const header = { name: req.name, id: existing.id, createdAt: existing.createdAt, updatedAt: now };
      const next = req.group ? createParamGroupPreset(cfg, req.group, header) : createFullTrainPreset(cfg, header, req.hardware);
      const updated = [...list];
      updated[idx] = next;
      return { ...save(updated), preset: next };
    }
    const header = { name:req.name, id: randomUUID(), createdAt:now, updatedAt:now };
    const result = req.group ? createParamGroupPreset(cfg, req.group, header) : createFullTrainPreset(cfg, header, req.hardware);
    return save([...list, result]);
  });
  route('PATCH', '/presets/:id', ({ body, params }) => {
    const id = presetId.parse(params.id), req = update.parse(body);
    const list = presets(), idx = list.findIndex((p) => p.id === id);
    if (idx < 0) throw new PackError('PRESET_NOT_FOUND', '预设不存在', 404);
    const existing = list[idx]!, now = Date.now();
    const header = { id: existing.id, name: req.name ?? existing.name, createdAt: existing.createdAt, updatedAt: now };
    let next: z.infer<typeof entry>;
    if (req.config !== undefined) {
      const cfg = parseTrainConfig(req.config);
      next = 'group' in existing
        ? createParamGroupPreset(cfg, existing.group, header)
        : createFullTrainPreset(cfg, header, req.hardware ?? existing.defaultHardware);
    } else if (!('group' in existing) && req.hardware !== undefined) {
      const { defaultHardware: _prev, ...rest } = existing;
      next = entry.parse({
        ...rest, name: header.name, updatedAt: now,
        ...(req.hardware.trim() ? { defaultHardware: req.hardware.trim() } : {}),
      });
    } else {
      next = entry.parse({ ...existing, name: header.name, updatedAt: now });
    }
    const updated = [...list];
    updated[idx] = next;
    return { ...save(updated), preset: next };
  });
  route('POST', '/presets/import', ({ body }) => {
    const preset = entry.parse(body), now = Date.now();
    return save([...presets(), { ...preset, id:randomUUID(), createdAt:now, updatedAt:now }]);
  });
  route('POST', '/presets/:id/apply', ({ body, params }) => {
    const { config } = z.object({ config:z.unknown() }).strict().parse(body);
    const preset = entry.parse(presets().find(p => p.id === params.id));
    const current = parseTrainConfig(config);
    if (current.rawOverride.locked) return { ok:false, error:'请先解除源码锁定' };
    if ('mode' in preset && current.mode !== preset.mode) return { ok:false, error:'请先切换到预设对应的模式' };
    return { ok:true, config: 'group' in preset ? applyParamGroupPreset(current, preset)
      : applyFullTrainPreset(current, preset), hardware:'defaultHardware' in preset ? preset.defaultHardware : undefined };
  });
  route('DELETE', '/presets/:id', ({ params }) => save(presets().filter(p => p.id !== params.id)));
}
