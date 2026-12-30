import { canInspectCatalogShards } from './assetShardIndex.js';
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
import { registerCompatAssets } from './compatAssets.js';
import {
  ACTIVE_DEPLOY_STATUSES, buildInvalidTargetResponse, INVALID_BODY_ERROR, listPluginComfyRuns, lookupPluginComfyRun,
  UNKNOWN_RUN_ID_ERROR, type ParsedTargetRunId,
} from './comfyTargetGuard.js';
import {
  ComfyLinkedSelectionBodySchema, ComfyPresetBodySchema, ControlRequestBodySchema,
  FleetLaunchBodySchema, StopOptionsBodySchema,
} from './comfyRouteSchemas.js';
import { createRecentLoraReader } from './comfyRecentLoras.js';
import { previewComfyLinkedSelection } from './comfySelections.js';
import { scanLocalDesktopAssets } from './localDesktopReader.js';
import { scanLocalDesktopAssetsAsync } from './localDesktopAsync.js';
import { checkPortAvailability, DEFAULT_COMFY_PORT } from './portProbe.js';

export interface ComfyServerDeps extends ComfyRunnerDeps {
  /** Optional explicit path for read-only installations.json inspection (tests / explicit config only). */
  installationsJsonPath?: string;
  launchCompatibility?: 'legacy';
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

      const assetScanOptions = () => ({
        desktopExe: ctx.settings.get<string>('comfyDesktopExe', '').trim(),
        workflowsDir: runner.getWorkflowsDir(),
        outputDir: runner.getOutputRoot(),
        localLorasDir: runner.getLocalLorasDir(),
        installationsJsonPath: deps.installationsJsonPath||ctx.settings.get<string>('comfyInstallationsFile','').trim()||undefined,
      });
      const scanAssets = () => scanLocalDesktopAssets(assetScanOptions());

      const buildMeta = async () => {
        const local = await scanLocalDesktopAssetsAsync(assetScanOptions());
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
          catalogShardPreflight: canInspectCatalogShards(primaryStorage),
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

      ctx.runs.registerReattachHandler(ctx.pluginId, async run => {
        if(v3(run))return fleet.reattach(run);
        if(deps.launchCompatibility==='legacy'||run.legacyReadOnly||!run.session?.endpoint||!run.session.accountId||!run.session.startedAt)
          return runner.reattach(run);
        const marker='legacy-'+run.id;
        const config={...run.config,__comfyInstance:marker};
        ctx.runs.updateRun(run.id,{config});
        try{await fleet.reattach({...run,config});}
        catch{
          const actual=ctx.runs.getRun(run.id);
          if(actual?.config.__comfyInstance===marker){
            const {__comfyInstance:_marker,...rest}=actual.config;
            ctx.runs.updateRun(run.id,{config:rest});
          }
          await runner.reattach(run);
        }
      });

      ctx.registerRoute({ method: 'GET', path: '/meta', handler: async () => ({ body: await buildMeta() }) });
      ctx.registerRoute({ method: 'GET', path: '/presets', handler: () => ({ body: { ok: true, presets: presetStore.list() } }) });
      ctx.registerRoute({
        method: 'POST', path: '/presets',
        handler: (req) => {
          const parsed = ComfyPresetBodySchema.safeParse(req.body);
          if (!parsed.success) return { status: 400, body: { ok: false, error: parsed.error.issues[0]?.message ?? '预设对象格式无效' } };
          const res = presetStore.saveCustom(parsed.data);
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
        handler: async () => {
          const exe = ctx.settings.get<string>('comfyDesktopExe', '').trim();
          if (!exe) return { status: 400, body: { ok: false, error: '尚未配置本机 Comfy Desktop 路径，请前往系统设置填写' } };
          let isFile = false;
          try { const lst = await fs.promises.lstat(exe); isFile = !lst.isSymbolicLink() && lst.isFile(); } catch { isFile = false; }
          if (!isFile) return { status: 400, body: { ok: false, error: `找不到有效的可执行程序：${exe}` } };
          const child = spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore' });
          child.on('error', () => {});
          child.unref();
          return { body: { ok: true, message: '已拉起本机 Comfy Desktop' } };
        },
      });

      registerCompatAssets(ctx,runner,fleet,resolveRunningTarget);

      ctx.registerRoute({
        method: 'POST', path: '/launch-selection',
        handler: async (req) => {
          const parsed = ComfyLinkedSelectionBodySchema.safeParse(req.body);
          if (!parsed.success) return { body: { ok: false, error: parsed.error.issues[0]?.message ?? '选择请求必须为 JSON 对象' } };
          return { body: await previewComfyLinkedSelection(ctx, runner.getOutputRoot(), parsed.data, req.signal) };
        },
      });
      ctx.registerRoute({method:'POST',path:'/start',handler:async req=>{
        const parsed = FleetLaunchBodySchema.safeParse(req.body);
        if (!parsed.success) return { status: 400, body: { ok: false, error: parsed.error.issues[0]?.message ?? '启动参数无效' } };
        if(deps.launchCompatibility==='legacy')return runner.start(parsed.data,req.signal);
        try{return {body:await fleet.launch(parsed.data,req.signal)};}
        catch(error){return {status:400,body:{ok:false,error:error instanceof Error?error.message:'云端启动未完成'}};}
      }});
      ctx.registerRoute({
        method: 'POST', path: '/restart-service',
        handler: (req) => {
          const p = ControlRequestBodySchema.safeParse(req.body);
          if (!p.success) return buildInvalidTargetResponse(p.error.issues[0]?.message ?? INVALID_BODY_ERROR);
          const id = p.data.target.runId;
          const selected=id?ctx.runs.getRun(id):null;
          if(!selected||!v3(selected))return runner.restartService(id);
          const slot=fleet.get(selected.id);
          return fleet.withBusy(slot,()=>slot.runner.restartService(selected.id));
        },
      });
      ctx.registerRoute({
        method: 'POST', path: '/confirm-drive',
        handler: (req) => {
          const p = ControlRequestBodySchema.safeParse(req.body);
          if (!p.success) return buildInvalidTargetResponse(p.error.issues[0]?.message ?? INVALID_BODY_ERROR);
          const id = p.data.target.runId;
          const selected=id?ctx.runs.getRun(id):null;
          return selected&&v3(selected)?fleet.get(selected.id).runner.confirmDrive(selected.id):runner.confirmDrive(id);
        },
      });
      ctx.registerRoute({
        method: 'POST', path: '/stop',
        handler: async (req) => {
          const p = StopOptionsBodySchema.safeParse(req.body);
          if (!p.success) return buildInvalidTargetResponse(p.error.issues[0]?.message ?? INVALID_BODY_ERROR);
          const { target, stopSession } = p.data;
          if(target.kind==='explicit'){
            const selected=ctx.runs.getRun(target.runId);
            if(selected&&v3(selected)){
              try{return {body:await fleet.stop(selected.id,stopSession?'discard':'disconnect')};}
              catch(error){return {status:409,body:{ok:false,error:error instanceof Error?error.message:'停止未完成'}};}
            }
          }
          return runner.stop(target.kind === 'explicit' ? { runId: target.runId, stopSession } : { stopSession });
        },
      });
    },
  });
}

export default createComfyServerPlugin();
