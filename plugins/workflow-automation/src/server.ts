import crypto from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  AutoRelayCheckpointSchema, defineServerPlugin,
  type PluginContext,
  type PluginDiagnosticItem,
  type PluginRouteDefinition,
  type PluginServerModule,
} from '@stelaxis/plugin-sdk';
import { createDefaultExecutor, listAvailableDatasets } from './computeGate.js';
import { expandGridSweep } from './gridExpander.js';
import { createWorkflowNotifier } from './notifier.js';
import { WorkflowQueueStore } from './queueStore.js';
import { WorkflowScheduler } from './scheduler.js';
import {
  CancelQueueItemInputSchema,
  DEFAULT_MAX_TOTAL_CU_BUDGET,
  DEFAULT_MIN_BALANCE_CU,
  EnqueueJobInputSchema,
  GridSweepRequestSchema,
  NotifyTestRequestSchema,
  PauseQueueInputSchema,
  ResumeQueueInputSchema,
  WebhookFormatSchema,
  WORKFLOW_PLUGIN_ID,
  type WebhookTransport,
  type WorkflowJobExecutor,
  type WorkflowSettings,
} from './types.js';

export interface WorkflowPluginOptions {
  executor?: WorkflowJobExecutor;
  webhookTransport?: WebhookTransport;
  allowDefaultWebhookFetch?: boolean;
  now?: () => number;
  tickIntervalMs?: number;
  disableInterval?: boolean;
}

function readBudgetSetting(val: unknown, fallback: number): number {
  if (val === undefined || val === null || val === '') return fallback;
  const num = Number(val);
  return Number.isFinite(num) ? num : Number.NaN;
}

function readFiniteNonNegative(val: unknown, fallback: number): number {
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

function readSettings(ctx: PluginContext): WorkflowSettings {
  const parsedFormat = WebhookFormatSchema.safeParse(ctx.settings.get<string>('webhookFormat', 'auto'));
  return {
    webhookUrl: String(ctx.settings.get<string>('webhookUrl', '') ?? '').trim(),
    webhookSecret: String(ctx.settings.get<string>('webhookSecret', '') ?? ''),
    webhookFormat: parsedFormat.success ? parsedFormat.data : 'auto',
    maxTotalCuBudget: readBudgetSetting(ctx.settings.get<number>('maxTotalCuBudget', DEFAULT_MAX_TOTAL_CU_BUDGET), DEFAULT_MAX_TOTAL_CU_BUDGET),
    minBalanceCu: readFiniteNonNegative(ctx.settings.get<number>('minBalanceCu', DEFAULT_MIN_BALANCE_CU), DEFAULT_MIN_BALANCE_CU),
    defaultAutoRelay: Boolean(ctx.settings.get<boolean>('defaultAutoRelay', false)),
  };
}

const formatZodError = (issues: readonly { message: string }[]): string => issues[0]?.message || '请求参数校验失败';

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
          return { webhookUrl: s.webhookUrl, webhookSecret: s.webhookSecret, webhookFormat: s.webhookFormat };
        },
        transport: opts.webhookTransport,
        allowDefaultFetch: opts.allowDefaultWebhookFetch ?? false,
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
          return phase === 'ready'
            ? route.handler(req)
            : { status: 503, body: { ok: false, error: startupError() } };
        },
      });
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
        if (ev.scope === ctx.pluginId) void tick();
      });
      ctx.events.on('compute.changed', () => { void tick(); });
      ctx.events.on('dataset.changed', () => { void tick(); });

      ctx.registry.registerWorkflowPort({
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
        listQueue: async () => store.listSdkQueue(),
      });

      ctx.registerRoute({ method: 'GET', path: '/state', handler: () => ({ body: scheduler.getSnapshot() }) });
      ctx.registerRoute({
        method: 'GET',
        path: '/datasets',
        handler: async () => ({ body: { ok: true, ...(await listAvailableDatasets(ctx)) } }),
      });
      ctx.registerRoute({
        method: 'GET',
        path: '/queue',
        handler: () => {
          const s = scheduler.getSnapshot();
          return { body: { ok: true, items: s.items, counts: s.counts, paused: s.paused, pauseReason: s.pauseReason } };
        },
      });
      registerQueueMutation({
        method: 'POST',
        path: '/queue',
        handler: async (req) => {
          const parsed = EnqueueJobInputSchema.safeParse(req.body ?? {});
          if (!parsed.success) return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
          const item = await scheduler.enqueue(parsed.data);
          return { body: { ok: true, queueId: item.id, item } };
        },
      });
      ctx.registerRoute({
        method: 'POST',
        path: '/grid-preview',
        handler: (req) => {
          const parsed = GridSweepRequestSchema.safeParse(req.body ?? {});
          if (!parsed.success) return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
          try {
            return { body: { ok: true, preview: expandGridSweep(parsed.data, { maxTotalCuBudget: readSettings(ctx).maxTotalCuBudget }) } };
          } catch (err) {
            return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
          }
        },
      });
      registerQueueMutation({
        method: 'POST',
        path: '/grid-enqueue',
        handler: async (req) => {
          const parsed = GridSweepRequestSchema.safeParse(req.body ?? {});
          if (!parsed.success) return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
          try {
            let preview = expandGridSweep(parsed.data, { maxTotalCuBudget: readSettings(ctx).maxTotalCuBudget });
            if (store.getBatch(preview.batchId)) {
              preview = expandGridSweep(parsed.data, {
                maxTotalCuBudget: readSettings(ctx).maxTotalCuBudget,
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
        method: 'POST',
        path: '/pause',
        handler: async (req) => {
          const parsed = PauseQueueInputSchema.safeParse(req.body ?? {});
          if (!parsed.success) return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
          return { body: { ok: true, state: await scheduler.pause(parsed.data.reason) } };
        },
      });
      registerQueueMutation({
        method: 'POST',
        path: '/resume',
        handler: async (req) => {
          const parsed = ResumeQueueInputSchema.safeParse(req.body ?? {});
          if (!parsed.success) return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
          return { body: { ok: true, state: await scheduler.resume(parsed.data.resetCircuitBreaker ?? true) } };
        },
      });
      registerQueueMutation({
        method: 'POST',
        path: '/queue/:id/cancel',
        handler: async (req) => {
          const parsed = CancelQueueItemInputSchema.safeParse(req.body ?? {});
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
          const res = await scheduler.prioritizeItem(req.params.id || '');
          return res.ok ? { body: { ok: true, item: res.item } } : { status: res.status ?? 400, body: { ok: false, error: res.error } };
        },
      });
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
            },
          );
          const ok = result.webhookAttempted ? result.webhookOk : result.desktopEmitted;
          return { body: { ok, result, ...(result.error ? { error: result.error } : {}) } };
        },
      });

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
