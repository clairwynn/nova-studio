import type {PluginContext,PluginRouteDefinition} from '@stelaxis/plugin-sdk';
import {z} from 'zod';
import {DEFAULT_MAX_TOTAL_CU_BUDGET,DEFAULT_MIN_BALANCE_CU,WebhookFormatSchema,
 NotifyTestRequestSchema,type WorkflowSettings,type WorkflowNotifierPort} from './types.js';
import type {WorkflowScheduler} from './scheduler.js';
import {guardQueueData} from './queuePolicy.js';
import {NewPipeline,Stage} from './pipelineSchema.js';
const formatZodError=(issues:readonly {message:string}[])=>issues[0]?.message||'请求参数校验失败';

function readBudgetSetting(val: unknown, fallback: number): number {
  if (val === undefined || val === null || val === '') return fallback;
  const num = Number(val);
  return Number.isFinite(num) ? num : Number.NaN;
}

function readFiniteNonNegative(val: unknown, fallback: number): number {
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

export function readSettings(ctx: PluginContext): WorkflowSettings {
  const parsedFormat = WebhookFormatSchema.safeParse(ctx.settings.get<string>('webhookFormat', 'auto'));
  return {
    desktopNotify:ctx.settings.get<boolean>('desktopNotify',true)===true,
    webhookEnabled:ctx.settings.get<boolean>('webhookEnabled',false)===true,
    failureThreshold:z.number().int().min(1).max(50).catch(3).parse(ctx.settings.get('failureThreshold',3)),
    webhookUrl: String(ctx.settings.get<string>('webhookUrl', '') ?? '').trim(),
    webhookSecret: String(ctx.settings.get<string>('webhookSecret', '') ?? ''),
    webhookFormat: parsedFormat.success ? parsedFormat.data : 'auto',
    maxTotalCuBudget: readBudgetSetting(ctx.settings.get<number>('maxTotalCuBudget', DEFAULT_MAX_TOTAL_CU_BUDGET), DEFAULT_MAX_TOTAL_CU_BUDGET),
    minBalanceCu: readFiniteNonNegative(ctx.settings.get<number>('minBalanceCu', DEFAULT_MIN_BALANCE_CU), DEFAULT_MIN_BALANCE_CU),
    defaultAutoRelay: Boolean(ctx.settings.get<boolean>('defaultAutoRelay', false)),
  };
}

const options=z.object({
  desktopNotify:z.boolean(),webhookEnabled:z.boolean(),
  webhookUrl:z.string().trim().max(1024).optional(),webhookSecret:z.string().max(512).optional(),
  webhookFormat:WebhookFormatSchema,failureThreshold:z.number().int().min(1).max(50),
  minBalanceCu:z.number().finite().nonnegative(),maxTotalCuBudget:z.number().finite().nonnegative(),
  defaultAutoRelay:z.boolean(),
}).strict();
const guardedQueueInput=z.unknown().transform(raw=>{guardQueueData(raw);return raw;});
const changeBody=guardedQueueInput.pipe(z.object({op:z.enum(['up','down','pause','resume','retry','delete'])}).strict());
const pipelineBody=guardedQueueInput.pipe(NewPipeline);
const stageBody=guardedQueueInput.pipe(Stage);
export function registerWorkflowOptions(ctx:PluginContext,scheduler:WorkflowScheduler,notifier:WorkflowNotifierPort,
  registerQueueMutation:(r:PluginRouteDefinition)=>void,now:()=>number){
  registerQueueMutation({method:'POST',path:'/options',handler:r=>{
    const changes=options.parse(r.body),url=changes.webhookUrl??readSettings(ctx).webhookUrl;
    if((url||changes.webhookEnabled)&&!notifier.validateWebhookUrl(url).ok)throw new Error('请填写有效的公网 HTTPS 通知地址');
    const secretKeys=new Set(['webhookUrl','webhookSecret']);
    for(const [key,value] of Object.entries(changes)){
      if(key!=='webhookEnabled'&&value!==undefined)ctx.settings.set(key,value,{secret:secretKeys.has(key)});
    }
    ctx.settings.set('webhookEnabled',changes.webhookEnabled);
    return {body:{ok:true}};
  }});
  registerQueueMutation({method:'POST',path:'/queue/:id/change',handler:async r=>{
    const parsed=changeBody.parse(r.body);
    await scheduler.edit(r.params.id||'',parsed.op);
    return {body:{ok:true}};
  }});
  registerQueueMutation({method:'POST',path:'/pipelines',handler:async r=>{
    const body=pipelineBody.parse(r.body);
    return {body:{ok:true,...await scheduler.pipeline(body)}};
  }});
  registerQueueMutation({method:'POST',path:'/pipelines/:id/stages',handler:async r=>{
    const body=stageBody.parse(r.body);
    return {body:{ok:true,...await scheduler.pipeline(body,z.string().min(1).parse(r.params.id))}};
  }});
  registerQueueMutation({
    method: 'POST',
    path: '/notify-test',
    handler: async (req) => {
      const parsed = NotifyTestRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
      const settings = readSettings(ctx);
      const candidateUrl = (parsed.data.webhookUrl ?? settings.webhookUrl).trim();
      const secrets = [settings.webhookSecret, parsed.data.webhookSecret ?? '', candidateUrl].filter(Boolean);
      if (candidateUrl) {
        const check = notifier.validateWebhookUrl(candidateUrl);
        if (!check.ok) {
          return { status: 400, body: { ok: false, error: notifier.redactSensitiveText(check.error ?? 'Webhook 地址不合法', secrets) } };
        }
      }
      const result = await notifier.notify(
        {
          level: 'info',
          title: parsed.data.title ?? 'Stelaxis 自动化测试通知',
          body: parsed.data.body ?? '这是一条来自任务队列插件的连通性测试消息。',
          eventType: 'test',
          timestamp: now(),
        },
        {
          ...(parsed.data.webhookUrl !== undefined ? { webhookUrl: parsed.data.webhookUrl } : {}),
          ...(parsed.data.webhookSecret !== undefined ? { webhookSecret: parsed.data.webhookSecret } : {}),
          ...(parsed.data.webhookFormat !== undefined ? { webhookFormat: parsed.data.webhookFormat } : {}),
          ...(parsed.data.webhookEnabled !== undefined ? { webhookEnabled: parsed.data.webhookEnabled } : {}),
          ...(parsed.data.desktopNotify !== undefined ? { desktopNotify: parsed.data.desktopNotify } : {}),
        },
      );
      const ok = result.webhookAttempted ? result.webhookOk : result.desktopEmitted;
      const fallbackError = ok ? undefined : '桌面通知与 Webhook 均未开启';
      return { body: { ok, result, ...(result.error || fallbackError ? { error: result.error ?? fallbackError } : {}) } };
    },
  });

}
