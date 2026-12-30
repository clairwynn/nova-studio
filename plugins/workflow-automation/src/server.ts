import { registerQueueReads } from './queueReadRoutes.js';
import crypto from 'node:crypto';
import {z} from 'zod';
import {readSettings,registerWorkflowOptions} from './workflowOptions.js';
import {queueReferences,guardQueueData} from './queuePolicy.js';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  AutoRelayCheckpointSchema, defineServerPlugin,
  type PluginContext,
  type PluginDiagnosticItem,
  type PluginRouteDefinition,
  type PluginServerModule,
} from '@stelaxis/plugin-sdk';
import { createDefaultExecutor } from './computeGate.js';
import { expandGridSweep } from './gridExpander.js';
import { createWorkflowNotifier } from './notifier.js';
import { WorkflowQueueStore } from './queueStore.js';
import { WorkflowScheduler } from './scheduler.js';
import {
  CancelQueueItemInputSchema,
  EnqueueJobInputSchema,
  GridSweepRequestSchema,
  PauseQueueInputSchema,
  ResumeQueueInputSchema,
  WORKFLOW_PLUGIN_ID,
  type WebhookTransport,
  type WorkflowJobExecutor,
} from './types.js';

export interface WorkflowPluginOptions {
  executor?: WorkflowJobExecutor;
  webhookTransport?: WebhookTransport;
  allowDefaultWebhookFetch?: boolean;
  now?: () => number;
  tickIntervalMs?: number;
  disableInterval?: boolean;
}

const formatZodError = (issues: readonly { message: string }[]): string => issues[0]?.message || '请求参数校验失败';
const guardedQueueInput = z.unknown().transform((raw) => { guardQueueData(raw); return raw; });
const GuardedEnqueueJobSchema = guardedQueueInput.pipe(EnqueueJobInputSchema);
const GuardedGridSweepSchema = guardedQueueInput.pipe(GridSweepRequestSchema);
const GuardedPauseQueueSchema = guardedQueueInput.pipe(PauseQueueInputSchema);
const GuardedResumeQueueSchema = guardedQueueInput.pipe(ResumeQueueInputSchema);
const GuardedCancelQueueItemSchema = guardedQueueInput.pipe(CancelQueueItemInputSchema);
const GuardedPrioritizeSchema = guardedQueueInput.pipe(z.object({}).strict());

export function createWorkflowPlugin(opts: WorkflowPluginOptions = {}): PluginServerModule {
  return defineServerPlugin({
    activate(ctx: PluginContext) {
      const now = opts.now ?? (() => Date.now());
      let sawTrainingWorkload = false;
      let trainingWorkloadActive: boolean | null = null;

      const store = new WorkflowQueueStore(ctx.dataDir, now, { deferRecovery: true });
      const notifier = createWorkflowNotifier({
        emitEvent: (ev) => ctx.events.emit(ev),
        getSettings: () => {
          const s = readSettings(ctx);
          return {webhookUrl:s.webhookUrl,webhookSecret:s.webhookSecret,webhookFormat:s.webhookFormat,
            desktopNotify:s.desktopNotify,webhookEnabled:!!opts.webhookTransport||s.webhookEnabled};
        },
        transport: opts.webhookTransport,
        allowDefaultFetch: opts.allowDefaultWebhookFetch ?? true,
      });

      const executor = opts.executor ?? createDefaultExecutor(ctx, () => trainingWorkloadActive);
      const scheduler = new WorkflowScheduler({
        ctx, store, notifier, executor, getSettings: () => readSettings(ctx),
        isTrainingWorkloadActive: () => trainingWorkloadActive, now,
      });

      let phase: 'unpublished' | 'reconciling' | 'ready' | 'failed' | 'disposed' = 'unpublished';
      let startup: Promise<void> | undefined;
      const startupError = () => phase === 'failed' ? '工作流启动核查失败，请重载插件后重试' : '工作流正在完成启动核查，请稍后重试';
      const registerQueueMutation = (route: PluginRouteDefinition) => ctx.registerRoute({
        ...route,
        handler: async (req) => {
          if (phase === 'reconciling') await startup;
          if(phase!=='ready')return {status:503,body:{ok:false,error:startupError()}};
          try{
            return await route.handler(req);
          }catch(e){
            const message=e instanceof z.ZodError?'请核对任务配置':e instanceof Error?notifier.redactSensitiveText(e.message):'请求未完成';
            return {status:409,body:{ok:false,error:message}};
          }
        },
      });
      const safeRead=(handler:PluginRouteDefinition['handler']):PluginRouteDefinition['handler']=>async req=>{
        if(phase==='reconciling')await startup;
        if(phase==='failed'||phase==='disposed')return {status:503,body:{ok:false,error:startupError()}};
        return handler(req);
      };
      const tick = () => phase === 'ready' ? scheduler.tick() : undefined;
      const runEvent = (handle: () => void | Promise<void>) => {
        const onError = () => ctx.logger.warn('工作流未能处理任务状态变化');
        if (phase === 'ready') {
          void Promise.resolve(handle()).catch(onError);
        } else if (phase === 'reconciling') {
          void startup?.then(() => { if (phase === 'ready') return handle(); }).catch(onError);
        }
      };

      ctx.subscriptions.push({ dispose: () => { phase = 'disposed'; scheduler.dispose(); } });
      ctx.events.on('run.updated', (ev) => { runEvent(() => scheduler.handleRunUpdated(ev.run)); });
      ctx.events.on('train.checkpoint.saved', (ev) => { runEvent(() => scheduler.handleCheckpointSaved(ev)); });
      ctx.events.on('train.sample.ready', (ev) => { runEvent(() => scheduler.handleSampleReady(ev)); });
      ctx.events.on('plugin.changed', (ev) => {
        const workloads = ev.plugins.filter((p) => p.manifest.category === 'workload' && p.manifest.contributes.group === 'training');
        if (workloads.length > 0) {
          sawTrainingWorkload = true;
          trainingWorkloadActive = workloads.some((p) => p.status === 'active');
        } else if (sawTrainingWorkload) {
          trainingWorkloadActive = false;
        }
        if (phase === 'unpublished' && ev.plugins.some((plugin) =>
          plugin.manifest.id === ctx.pluginId && plugin.enabled && plugin.status === 'active')) {
          phase = 'reconciling';
          // Let the host snapshot persisted active runs before dispatch can add a new one.
          startup = nextTurn().then(() => {
            if (phase !== 'reconciling') return;
            store.reloadForActivation();
            return scheduler.reconcileOnStartup();
          }).then(() => {
            if (phase === 'reconciling') phase = 'ready';
          }).catch(() => {
            if (phase !== 'reconciling') return;
            phase = 'failed';
            ctx.logger.warn(startupError());
          });
          return startup;
        }
        void tick();
      });
      ctx.events.on('settings.changed', (ev) => {
        if (phase === 'ready' && (ev.scope === ctx.pluginId || ev.scope === 'stelaxis.provider-colab'
          || ctx.registry.listComputeProviders().some((p) => p.id === ev.scope))) void scheduler.computeChanged(true);
      });
      ctx.events.on('compute.changed', () => { if (phase === 'ready') void scheduler.computeChanged(); });
      ctx.events.on('dataset.changed', () => { void tick(); });

      ctx.registry.registerResourceRefProvider?.(()=>queueReferences(store.listItems()));
      const pipeline=async(input:unknown,id?:string)=>{
        if(phase==='reconciling')await startup;
        if(phase!=='ready')throw new Error(startupError());
        return scheduler.pipeline(input,id);
      };
      ctx.registry.registerWorkflowPort({
        enqueuePipeline:req=>pipeline(req),
        appendPipelineStage:(id,stage)=>pipeline(stage,z.string().min(1).parse(id)),
        id: WORKFLOW_PLUGIN_ID,
        enqueue: async (req) => {
          if (phase === 'reconciling') await startup;
          if (phase !== 'ready') throw new Error(startupError());
          const parsed = EnqueueJobInputSchema.safeParse(req);
          if (!parsed.success) throw new Error(formatZodError(parsed.error.issues));
          const checkpoint = req.relayCheckpoint === undefined ? undefined : AutoRelayCheckpointSchema.parse(req.relayCheckpoint);
          const item = await scheduler.enqueue({ ...parsed.data, relayCheckpoint: checkpoint });
          return { queueId: item.id };
        },
        listQueue: async () => { if(phase==='reconciling')await startup; return store.listSdkQueue(); },
      });

      registerQueueReads(ctx,scheduler,safeRead);
      const gridBudget=()=>{
        const value=readSettings(ctx).maxTotalCuBudget;
        if(!Number.isFinite(value)||value<0)throw new Error('累计 CU 预算配置无效');
        return Math.max(0,value-store.getState().totalSpentCu-store.heldCu());
      };
      registerQueueMutation({
        method: 'POST',
        path: '/queue',
        handler: async (req) => {
          const parsed = GuardedEnqueueJobSchema.safeParse(req.body ?? {});
          if (!parsed.success) return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
          const item = await scheduler.enqueue(parsed.data);
          return { body: { ok: true, queueId: item.id, item } };
        },
      });
      ctx.registerRoute({
        method: 'POST', path: '/grid-preview',
        handler: async (req) => {
          if (phase === 'reconciling') await startup;
          if (phase === 'failed' || phase === 'disposed') return { status: 503, body: { ok: false, error: startupError() } };
          try {
            const parsed = GuardedGridSweepSchema.safeParse(req.body ?? {});
            if (!parsed.success) return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
            return { body: { ok: true, preview: expandGridSweep(parsed.data, { maxTotalCuBudget: gridBudget() }) } };
          } catch (err) {
            return { status: 400, body: { ok: false, error: err instanceof Error ? notifier.redactSensitiveText(err.message) : String(err) } };
          }
        },
      });
      registerQueueMutation({
        method: 'POST',
        path: '/grid-enqueue',
        handler: async (req) => {
          const parsed = GuardedGridSweepSchema.safeParse(req.body ?? {});
          if (!parsed.success) return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
          try {
            let preview = expandGridSweep(parsed.data, { maxTotalCuBudget: gridBudget() });
            if (store.getBatch(preview.batchId)) {
              preview = expandGridSweep(parsed.data, {
                maxTotalCuBudget: gridBudget(),
                batchId: `${preview.batchId}-${crypto.randomBytes(3).toString('hex')}`,
              });
            }
            const enqueued = await scheduler.enqueueGrid(parsed.data, preview);
            return { body: { ok: true, batch: enqueued.batch, items: enqueued.items, preview } };
          } catch (err) {
            return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
          }
        },
      });
      registerQueueMutation({
        method: 'POST', path: '/pause',
        handler: async (req) => {
          const parsed = GuardedPauseQueueSchema.safeParse(req.body ?? {});
          if (!parsed.success) return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
          return { body: { ok: true, state: await scheduler.pause(parsed.data.reason) } };
        },
      });
      registerQueueMutation({
        method: 'POST', path: '/resume',
        handler: async (req) => {
          const parsed = GuardedResumeQueueSchema.safeParse(req.body ?? {});
          if (!parsed.success) return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
          return { body: { ok: true, state: await scheduler.resume(parsed.data.resetCircuitBreaker===true) } };
        },
      });
      registerQueueMutation({
        method: 'POST',
        path: '/queue/:id/cancel',
        handler: async (req) => {
          const parsed = GuardedCancelQueueItemSchema.safeParse(req.body ?? {});
          if (!parsed.success) return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
          const item = await scheduler.cancelItem(req.params.id || '', parsed.data.reason, {
            stopSession: parsed.data.stopSession,
            confirmNotAccepted: parsed.data.confirmNotAccepted,
          });
          if (!item) return { status: 404, body: { ok: false, error: `找不到队列任务：${req.params.id || ''}` } };
          return { body: { ok: true, item } };
        },
      });
      registerQueueMutation({
        method: 'POST',
        path: '/queue/:id/prioritize',
        handler: async (req) => {
          const parsed = GuardedPrioritizeSchema.safeParse(req.body ?? {});
          if (!parsed.success) return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
          const res = await scheduler.prioritizeItem(req.params.id || '');
          return res.ok ? { body: { ok: true, item: res.item } } : { status: res.status ?? 400, body: { ok: false, error: res.error } };
        },
      });
      registerWorkflowOptions(ctx,scheduler,notifier,registerQueueMutation,now);
      ctx.registerDiagnostic((): PluginDiagnosticItem[] => {
        const snap = scheduler.getSnapshot();
        const settings = readSettings(ctx);
        const startupFailed = phase === 'failed';
        const items: PluginDiagnosticItem[] = [
          {
            id: `${WORKFLOW_PLUGIN_ID}:queue`,
            label: '任务队列',
            ok: !startupFailed && !snap.circuitBreaker.tripped,
            severity: startupFailed ? 'error' : snap.circuitBreaker.tripped ? 'warning' : 'ok',
            detail: startupFailed ? startupError() : snap.circuitBreaker.tripped
              ? notifier.redactSensitiveText(snap.circuitBreaker.reason || '已触发连续失败熔断')
              : `队列共 ${snap.counts.total} 项（运行中 ${snap.counts.running} / 排队中 ${snap.counts.queued} / 累计 ${snap.totalSpentCu.toFixed(1)}/${snap.maxTotalCuBudget} CU）`,
          },
        ];
        if (settings.webhookUrl) {
          const valid = notifier.validateWebhookUrl(settings.webhookUrl);
          items.push({
            id: `${WORKFLOW_PLUGIN_ID}:webhook`,
            label: '自动化 Webhook 通知配置',
            ok: valid.ok,
            severity: valid.ok ? 'ok' : 'warning',
            detail: valid.ok
              ? '已配置合规 HTTPS Webhook（密钥与令牌已脱敏）'
              : notifier.redactSensitiveText(valid.error || 'Webhook 地址校验未通过', [settings.webhookSecret]),
          });
        } else {
          items.push({
            id: `${WORKFLOW_PLUGIN_ID}:webhook`,
            label: '自动化 Webhook 通知配置',
            ok: true,
            severity: 'info',
            detail: '未配置外部 Webhook，当前使用内置桌面通知事件',
          });
        }
        return items;
      });

      if (!opts.disableInterval) ctx.registerInterval(tick, opts.tickIntervalMs ?? 5_000);
    },
  });
}

export default createWorkflowPlugin();
