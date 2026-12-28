import {registerFleet} from './fleetRoutes.js';
import {scoped,v3} from './fleet.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  defineServerPlugin, type CachedModelEntry, type PluginContext, type PluginServerModule, type RunRecord,
} from '@stelaxis/plugin-sdk';
import { ComfyPresetStore } from './comfyPresets.js';
import { buildLatestRetryableRunSummary, readProviderPendingAllocations } from './comfyProviderInspect.js';
import { createComfyRunner, type ComfyRunnerDeps } from './comfyRunner.js';
import { validateRelativePathsInput } from './comfyScripts.js';
import {
  ACTIVE_DEPLOY_STATUSES, listPluginComfyRuns, lookupPluginComfyRun, parseControlRequestBody,
  parseStopOptions, UNKNOWN_RUN_ID_ERROR, type ParsedTargetRunId,
} from './comfyTargetGuard.js';
import { createRecentLoraReader } from './comfyRecentLoras.js';
import { ensureLinksActive, prepareDeliveredLora, previewComfyLinkedSelection, uploadDeliveredLora, type PreparedDelivery } from './comfySelections.js';
import { parseDeliverySelection } from './comfySelectionTypes.js';
import { scanLocalDesktopAssets } from './localDesktopReader.js';
import { checkPortAvailability, DEFAULT_COMFY_PORT } from './portProbe.js';

export interface ComfyServerDeps extends ComfyRunnerDeps {
  /** Optional explicit path for read-only installations.json inspection (tests / explicit config only). */
  installationsJsonPath?: string;
}

export type { RecentTrainedLoraItem } from './comfyRecentLoras.js';

export function createComfyServerPlugin(deps: ComfyServerDeps = {}): PluginServerModule {
  return defineServerPlugin({
    activate(ctx: PluginContext) {
      const presetStore = new ComfyPresetStore(ctx.dataDir);
      const fleet=registerFleet(ctx,presetStore,deps);
      const runner=createComfyRunner(scoped(ctx),presetStore,deps);
      const recent = createRecentLoraReader(ctx, runner.getOutputRoot);
      ctx.subscriptions.push({ dispose: () => runner.dispose() });

      const scanAssets = () => scanLocalDesktopAssets({
        desktopExe: ctx.settings.get<string>('comfyDesktopExe', '').trim(),
        workflowsDir: runner.getWorkflowsDir(),
        outputDir: runner.getOutputRoot(),
        localLorasDir: runner.getLocalLorasDir(),
        installationsJsonPath: deps.installationsJsonPath||ctx.settings.get<string>('comfyInstallationsFile','').trim()||undefined,
      });

      const buildMeta = async () => {
        const local = scanAssets();
        const providers = await Promise.all(
          ctx.registry.listComputeProviders().map(async (p) => {
            const ov = await p.getOverview().catch(() => null);
            const sessions = (ov?.sessions ?? [])
              .filter((s) => s.status === 'running' || s.status === 'starting')
              .map((s) => ({
                name: s.name, hardware: s.hardware, gpuName: s.gpuName,
                status: s.status, accountEmail: s.accountEmail, ...(s.endpoint ? { endpoint: s.endpoint } : {}),
              }));
            const pendingAllocations = await readProviderPendingAllocations(p, ov);
            return {
              id: p.id, displayName: p.displayName,
              supportsStorageMount: Boolean(p.mountStorage),
              supportsDirTransfer: Boolean(p.packAndUploadDir && p.downloadAndExtractDir),
              sessions,
              pendingAllocations,
            };
          }),
        );
        const pendingAllocations = providers.flatMap((pr) => pr.pendingAllocations.map((rec) => ({ ...rec, providerId: pr.id })));
        const latestRun = ctx.runs.listRuns({ kind: 'comfyui', pluginId: ctx.pluginId, limit: 1 })[0];
        const latestRetryableRun = buildLatestRetryableRunSummary(latestRun, pendingAllocations);
        const primaryStorage = ctx.registry.getStorageProvider();
        const cachedCloudModels: CachedModelEntry[] = primaryStorage ? await primaryStorage.listCachedModels().catch(() => []) : [];
        return {
          ...local,
          recentTrainedLoras: recent.read(), hasTrainerWorkload: recent.active(),
          hasComputeProvider: providers.length > 0,
          providers,
          pendingAllocations,
          latestRetryableRun,
          hasStorageCloud: Boolean(primaryStorage),
          storageProviders: ctx.registry.listStorageProviders().map((sp) => ({ id: sp.id, displayName: sp.displayName })),
          cachedCloudModels,
          defaultPort: DEFAULT_COMFY_PORT,
        };
      };

      const resolveRunningTarget = (target: Extract<ParsedTargetRunId, { ok: true }>) => {
        let run: RunRecord | undefined;
        if (target.kind === 'explicit') {
          const found = lookupPluginComfyRun(ctx, target.runId);
          if (!found) return { ok: false as const, response: { status: 404, body: { ok: false, stale: true, runId: target.runId, error: UNKNOWN_RUN_ID_ERROR } } };
          run = found;
        } else {
          run = listPluginComfyRuns(ctx, 1)[0];
        }
        if (!run || run.status !== 'running' || !run.session) {
          if (target.kind === 'explicit' && run) {
            const hasOtherActive = listPluginComfyRuns(ctx, 20).some((r) => r.id !== run.id && (r.status === 'running' || ACTIVE_DEPLOY_STATUSES.has(r.status)));
            if (hasOtherActive) {
              return { ok: false as const, response: { status: 409, body: { ok: false, stale: true, runId: target.runId, error: '该 ComfyUI 任务已失效，当前已有其他活跃任务正在运行或部署，未执行同步' } } };
            }
          }
          return { ok: false as const, response: { status: 400, body: { ok: false, error: '当前没有运行中的 ComfyUI 云端实例' } } };
        }
        const provider = ctx.registry.getComputeProvider(run.providerId);
        if (!provider) return { ok: false as const, response: { status: 400, body: { ok: false, error: '算力引擎未就绪' } } };
        return { ok: true as const, run, session: run.session, provider };
      };

      ctx.registerDiagnostic(() => {
        const local = scanAssets();
        return [{
          id: 'assets', label: 'ComfyUI 本地只读资产', ok: true,
          severity: local.workflowsDir || local.desktopExists ? 'ok' : 'info',
          detail: local.workflowsDir
            ? `工作流 ${local.workflowCount} 个 · LoRA ${local.loras.length} 个 · Desktop ${local.desktopExists ? '就绪' : '未配置'}`
            : `LoRA ${local.loras.length} 个（可在设置中配置本机工作流或 Comfy Desktop 路径）`,
        }];
      });

      ctx.runs.registerReattachHandler(ctx.pluginId, (run) => v3(run)?fleet.reattach(run):runner.reattach(run));

      ctx.registerRoute({ method: 'GET', path: '/meta', handler: async () => ({ body: await buildMeta() }) });
      ctx.registerRoute({ method: 'GET', path: '/presets', handler: () => ({ body: { ok: true, presets: presetStore.list() } }) });
      ctx.registerRoute({
        method: 'POST', path: '/presets',
        handler: (req) => {
          const res = presetStore.saveCustom(req.body);
          return res.ok ? { body: { ok: true, preset: res.preset, presets: res.presets } } : { status: res.status, body: { ok: false, error: res.error } };
        },
      });
      ctx.registerRoute({
        method: 'DELETE', path: '/presets/:id',
        handler: (req) => {
          const res = presetStore.deleteCustom(req.params.id ?? '');
          return res.ok ? { body: { ok: true, id: res.id, presets: res.presets } } : { status: res.status, body: { ok: false, error: res.error } };
        },
      });
      ctx.registerRoute({
        method: 'GET', path: '/port-check',
        handler: async (req) => {
          const rawPort = req.query.port?.trim();
          const port = rawPort === undefined || rawPort === '' ? DEFAULT_COMFY_PORT : Number(rawPort);
          const managedPorts = new Set<number>();
          for (const p of ctx.registry.listComputeProviders()) {
            const ov = await p.getOverview().catch(() => null);
            for (const fwd of ov?.forwards ?? []) {
              if (fwd.remotePort === 8188) managedPorts.add(fwd.localPort);
            }
          }
          const result = await checkPortAvailability(Number.isFinite(port) ? port : -1, { isPortOccupied: deps.isPortOccupied, managedPorts });
          return { body: { ok: true, ...result } };
        },
      });

      ctx.registerRoute({
        method: 'POST', path: '/launch-desktop',
        handler: () => {
          const exe = ctx.settings.get<string>('comfyDesktopExe', '').trim();
          if (!exe) return { status: 400, body: { ok: false, error: '尚未配置本机 Comfy Desktop 路径，请前往系统设置填写' } };
          let isFile = false;
          try { const lst = fs.lstatSync(exe); isFile = !lst.isSymbolicLink() && lst.isFile(); } catch { isFile = false; }
          if (!isFile) return { status: 400, body: { ok: false, error: `找不到有效的可执行程序：${exe}` } };
          const child = spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore' });
          child.on('error', () => {});
          child.unref();
          return { body: { ok: true, message: '已拉起本机 Comfy Desktop' } };
        },
      });

      ctx.registerRoute({
        method: 'POST', path: '/sync-lora',
        handler: async (req) => {
          const parsedBody = parseControlRequestBody(req.body);
          if (!parsedBody.ok) return parsedBody.response;
          const target = resolveRunningTarget(parsedBody.target);
          if (!target.ok) return target.response;
          const body = parsedBody.body;
          const refs = body.deliverySelection === undefined ? body.deliverySelections : [body.deliverySelection];
          const picks = refs === undefined ? [] : Array.isArray(refs) && refs.length > 0 && refs.length <= 20 ? refs.map(parseDeliverySelection) : [null];
          if (picks.some((pick) => !pick) || (body.deliverySelection !== undefined && body.deliverySelections !== undefined)) {
            return { status: 400, body: { ok: false, error: '交付权重选择无效' } };
          }
          const parsed = validateRelativePathsInput(body.loras ?? body.syncLocalLoras ?? body.syncLoras ?? [], '.safetensors', picks.length === 0);
          if (!parsed.ok) return { status: 400, body: { ok: false, error: parsed.error } };
          const verified: PreparedDelivery[] = [];
          try {
            for (const pick of picks) {
              if (!pick || verified.some((entry) => entry.selection.runId === pick.runId && entry.selection.index === pick.index)) continue;
              const file = await prepareDeliveredLora(ctx, runner.getOutputRoot(), pick, req.signal);
              const prior = verified.find((entry) => entry.remotePath === file.remotePath);
              if (prior) {
                file.dispose();
                if (prior.relPath !== file.relPath || prior.sha256 !== file.sha256) throw new Error('选中的交付权重同步位置冲突');
              } else verified.push(file);
            }
            const current = lookupPluginComfyRun(ctx, target.run.id);
            if (!current || current.status !== 'running' || current.session?.id !== target.session.id || req.signal?.aborted) {
              return { status: 409, body: { ok: false, stale: true, error: '当前 ComfyUI 任务已变化，未执行同步' } };
            }
            for (const file of verified) {
              ensureLinksActive(ctx, { delivery: file });
              await uploadDeliveredLora(target.provider, target.session, file, req.signal);
            }
            const res = await runner.syncAssets({
              runId: target.run.id, provider: target.provider, session: target.session,
              syncLoras: parsed.items.filter((item) => !verified.some((file) => file.relPath === item)), strictMissing: true, signal: req.signal,
            });
            const count = res.loraFiles + verified.length;
            return { body: { ok: true, syncedCount: count, loraFiles: count, uploaded: [...verified.map(({ relPath, remotePath }) => ({ relPath, remotePath })), ...res.uploaded] } };
          } catch (err) {
            return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
          } finally { for (const file of verified) file.dispose(); }
        },
      });

      ctx.registerRoute({
        method: 'POST', path: '/sync-assets',
        handler: async (req) => {
          const parsedBody = parseControlRequestBody(req.body);
          if (!parsedBody.ok) return parsedBody.response;
          const target = resolveRunningTarget(parsedBody.target);
          if (!target.ok) return target.response;
          const body = parsedBody.body;
          const lorasParsed = validateRelativePathsInput(body.syncLocalLoras ?? body.syncLoras ?? [], '.safetensors', false);
          if (!lorasParsed.ok) return { status: 400, body: { ok: false, error: lorasParsed.error } };
          let syncWorkflows: boolean | string[] = true;
          if (typeof body.syncWorkflows === 'boolean') syncWorkflows = body.syncWorkflows;
          else if (body.syncWorkflows !== undefined) {
            const wfParsed = validateRelativePathsInput(body.syncWorkflows, '.json', false);
            if (!wfParsed.ok) return { status: 400, body: { ok: false, error: wfParsed.error } };
            syncWorkflows = wfParsed.items;
          }
          try {
            const res = await runner.syncAssets({
              runId: target.run.id, provider: target.provider, session: target.session,
              syncWorkflows, syncLoras: lorasParsed.items, signal: req.signal,
            });
            return { body: { ok: true, workflowFiles: res.workflowFiles, loraFiles: res.loraFiles } };
          } catch (err) {
            return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
          }
        },
      });

      ctx.registerRoute({ method: 'POST', path: '/launch-selection', handler: async (req) => ({
        body: await previewComfyLinkedSelection(ctx, runner.getOutputRoot(), req.body, req.signal),
      }) });
      ctx.registerRoute({ method: 'POST', path: '/start', handler: (req) => runner.start(req.body, req.signal) });
      ctx.registerRoute({
        method: 'POST', path: '/restart-service',
        handler: (req) => { const p = parseControlRequestBody(req.body); return p.ok ? runner.restartService(p.target.runId) : p.response; },
      });
      ctx.registerRoute({
        method: 'POST', path: '/confirm-drive',
        handler: (req) => { const p = parseControlRequestBody(req.body); return p.ok ? runner.confirmDrive(p.target.runId) : p.response; },
      });
      ctx.registerRoute({
        method: 'POST', path: '/stop',
        handler: (req) => {
          const p = parseStopOptions(req.body);
          if (!p.ok) return p.response;
          return runner.stop(p.target.kind === 'explicit' ? { runId: p.target.runId, stopSession: p.stopSession } : { stopSession: p.stopSession });
        },
      });
    },
  });
}

export default createComfyServerPlugin();
