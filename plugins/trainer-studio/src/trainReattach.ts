import fs from 'node:fs';
import path from 'node:path';
import type { PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import { ownsCompatSession, reconnectCompatSession } from './compatSession.js';
import { confirmedCompatProvider } from './compatRelease.js';
import { probeCompatLaunch } from './compatLaunch.js';
import { resolveResumeInputFingerprint } from './artifactPolicy.js';
import { monitorRemoteAndFinish, type ActiveRunControl } from './monitor.js';
import { isProtectedGpu, resolveSafeLocalOutputDir, sanitizeJobName, shQuote } from './policy.js';
import { diagnoseTerminalTrainingError, diagnosticSecrets, redactDiagnosticText } from './trainingDiagnosis.js';
import {
  createG4GuardedProvider,
  detectProtectedG4Hardware,
  formatG4ProtectionLog,
} from './sessionReleaseGuard.js';


export const normCasePath = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

export const isInsideRootDir = (rootReal: string, targetReal: string): boolean => {
  const rel = path.relative(normCasePath(rootReal), normCasePath(targetReal));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

export function sanitizeRunIdSegment(runId: string): string {
  const cleaned = runId.trim().replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').replace(/\.{2,}/g, '_');
  return !cleaned ? 'run' : cleaned.length > 64 ? cleaned.slice(-64) : cleaned;
}

export function buildIsolatedOutputSegment(safeJobName: string, runId: string): string {
  const safeId = sanitizeRunIdSegment(runId);
  const maxPrefix = Math.max(1, 120 - 2 - safeId.length);
  const cleanJob = safeJobName.trim().replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').replace(/\.{2,}/g, '_');
  const prefix = (cleanJob || 'stelaxis_run').slice(0, maxPrefix).replace(/\.+$/, '') || 'stelaxis_run';
  return `${prefix}__${safeId}`;
}

export function resolveIsolatedLocalOutputDir(outputRoot: string, safeJobName: string, runId: string): string {
  const segment = buildIsolatedOutputSegment(safeJobName, runId);
  if (/[\\/]/.test(segment) || segment === '.' || segment === '..') throw new Error(`非法任务隔离目录名：${segment}`);
  const candidate = resolveSafeLocalOutputDir(outputRoot, segment);
  const resolvedRoot = path.resolve(outputRoot);
  let rootReal = resolvedRoot;
  try {
    if (!fs.statSync(resolvedRoot).isDirectory()) throw new Error(`本地输出根非目录：${resolvedRoot}`);
    rootReal = fs.realpathSync(resolvedRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  try {
    const lst = fs.lstatSync(candidate);
    if (lst.isSymbolicLink() || !lst.isDirectory()) throw new Error(`本地输出目录不安全或非目录：${candidate}`);
    if (!isInsideRootDir(rootReal, fs.realpathSync(candidate))) throw new Error(`本地输出目录越界：${candidate}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  return candidate;
}

function hasRunIdTag(dirPath: string, runId: string): boolean {
  const cleanId = runId.trim();
  if (!cleanId) return false;
  const base = normCasePath(path.basename(path.resolve(dirPath)));
  const raw = normCasePath(cleanId);
  const safe = normCasePath(sanitizeRunIdSegment(cleanId));
  return base === raw || base === safe || base.endsWith(`__${raw}`) || base.endsWith(`__${safe}`);
}

export function resolveReattachLocalOutputDir(run: RunRecord, outputRoot: string, safeJobName: string): string {
  const raw = typeof run.config?.localOutputDir === 'string' ? run.config.localOutputDir.trim() : '';
  if (raw && !raw.includes('\0') && path.isAbsolute(raw)) {
    const candidate = path.resolve(raw);
    const resolvedRoot = path.resolve(outputRoot);
    let rootReal = resolvedRoot;
    try {
      rootReal = fs.realpathSync(resolvedRoot);
    } catch { /* lexical fallback */ }
    const lexicalInside = isInsideRootDir(resolvedRoot, candidate);
    if (lexicalInside || hasRunIdTag(candidate, run.id)) {
      try {
        const lst = fs.lstatSync(candidate);
        if (!lst.isSymbolicLink() && lst.isDirectory() && (!lexicalInside || isInsideRootDir(rootReal, fs.realpathSync(candidate)))) {
          return candidate;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          try {
            const parent = path.dirname(candidate);
            const pLst = fs.lstatSync(parent);
            if (
              !pLst.isSymbolicLink() &&
              pLst.isDirectory() &&
              (!lexicalInside || isInsideRootDir(rootReal, path.join(fs.realpathSync(parent), path.basename(candidate))))
            ) {
              return candidate;
            }
          } catch (pErr) {
            if ((pErr as NodeJS.ErrnoException)?.code === 'ENOENT') return candidate;
          }
        }
      }
    }
  }
  return resolveIsolatedLocalOutputDir(outputRoot, safeJobName, run.id);
}

export function createReattachHandler(
  ctx: PluginContext,
  controls: Map<string, ActiveRunControl>,
  cleanupControl: (runId: string) => void,
  getLocalOutputRoot: () => string,
): (run: RunRecord) => Promise<void> {
  const attaching=new Set<string>();
  return async (run) => {
    if (controls.has(run.id)||attaching.has(run.id)) return;
    if (run.status !== 'running' && !(run.status==='installing'&&run.config.launchPending===true)) {
      throw new Error(`任务在启动前阶段（${run.status}）中断，无法自动续接监控`);
    }
    const provider = ctx.registry.getComputeProvider(run.providerId);
    const engine = run.engineId ? ctx.registry.getTrainingEngine(run.engineId) : null;
    if (!provider || !engine || !run.session || !run.remoteRunDir) {
      throw new Error('缺少算力插件或训练器引擎，无法重附着');
    }
    attaching.add(run.id);
    const abort=new AbortController();
    let claim:Awaited<ReturnType<typeof reconnectCompatSession>>|undefined;
    try {
      claim=await reconnectCompatSession(ctx,provider,run);
      const {live}=claim;
      const originalRoot=run.remoteRunDir;
      const reattachedResumeFp = (await resolveResumeInputFingerprint(run)) ?? undefined;
      if(run.config.launchPending===true||run.config.compatLaunchId!==undefined){
        run=await probeCompatLaunch({ctx,run,provider,session:live},abort.signal);
      }else{
        // Earlier versions did not persist a claim file. Only already-running records qualify here.
        const current=ctx.runs.getRun(run.id);
        if(current?.status!=='running'||current.config.launchPending||!ownsCompatSession(ctx,run,live,current))
          throw new Error('原任务已变化，无法接回');
        const probe = await provider.exec(live,
          'test -f '+shQuote(originalRoot+'/train.pid')+' || test -f '+shQuote(originalRoot+'/train.exit'),
          {timeoutMs:10000,signal:abort.signal});
        if(!probe.ok||probe.exitCode!==0)throw new Error('未检测到原任务的训练进程或退出文件');
      }
      const attached=ctx.runs.getRun(run.id);
      if(!run.remoteRunDir||attached?.status!=='running'||attached.config.launchPending||
          !ownsCompatSession(ctx,run,live,attached)||ctx.registry.getTrainingEngine(run.engineId!)!==engine||
          ctx.registry.getComputeProvider(run.providerId)!==provider)throw new Error('会话已变化，无法接回');
      const safeName = sanitizeJobName(String(run.config.jobName || ''), run.id);
      const localOutputDir = resolveReattachLocalOutputDir(run, getLocalOutputRoot(), safeName);
      const remoteOutputDir = `${run.remoteRunDir}/output`;
      const driveOutputDir = typeof run.config.driveOutputDir === 'string' ? run.config.driveOutputDir : undefined;
      const session = live;
      const profileId =
        typeof run.config.profileId === 'string' && run.config.profileId.trim()
          ? run.config.profileId.trim()
          : typeof run.config.recipeId === 'string' && run.config.recipeId.trim()
            ? run.config.recipeId.trim()
            : undefined;
      const protectedLabel = detectProtectedG4Hardware({
        session: live,
        fallbackSession: run.session,
        requestedHardware: run.config?.hardware,
      });
      const isG4 = Boolean(protectedLabel) || isProtectedGpu(live.hardware, live.gpuName);
      const guardedProvider = protectedLabel
        ? createG4GuardedProvider(
            provider,
            { session: live, fallbackSession: run.session, requestedHardware: run.config?.hardware },
            (target, label) => {
              ctx.runs.appendLog(run.id, 'warn', formatG4ProtectionLog(target.name, label, 'finish'));
            },
          )
        : provider;
      const ctrl: ActiveRunControl = {
        runId: run.id,
        abort,
        cancelled: false,
        stopSessionRequested: false,
        provider: guardedProvider,
        engine,
        session,
        remoteRunDir: run.remoteRunDir,
        remoteDatasetDir: `${run.remoteRunDir}/dataset`,
        remoteOutputDir,
        remoteSecretsPath: `${run.remoteRunDir}/secrets.env`,
        driveOutputDir,
        localOutputDir,
        profileId,
        sampleDedupeSet: new Set<string>(),
        ...(reattachedResumeFp ? { resumeInputFingerprint: reattachedResumeFp } : {}),
      };
      if(!protectedLabel)ctrl.provider=confirmedCompatProvider(ctx,run,ctrl,provider,session);
      controls.set(run.id, ctrl);
      ctx.runs.appendLog(run.id, 'info', `[+] 服务重启后已自动重附着云端会话 ${live.name}，继续监控与 15m 自动续期`);
      const protectedRun: RunRecord = isG4 || session.reused || session.unmanaged ? { ...run, autoStop: false } : run;
      void monitorRemoteAndFinish({
        ctx,
        run: protectedRun,
        ctrl,
        provider: ctrl.provider!,
        engine,
        session,
        remoteRunDir: run.remoteRunDir,
        remoteOutputDir,
        useDrive: Boolean(run.config.useDrive && provider.mountStorage),
        driveOutputDir,
        localOutputDir,
        requireVerifiedRecovery: true,
      })
        .catch(async (err) => {
          if (ctrl.pluginDisposing || ctrl.gracefulStopFailed) return;
          const message = redactDiagnosticText(err instanceof Error ? err.message : String(err), diagnosticSecrets(ctx));
          const latest = ctx.runs.getRun(run.id) ?? run;
          const trainingDiagnostic = await diagnoseTerminalTrainingError({ ctx, run: latest, engine, session, message });
          if (ctrl.pluginDisposing) return;
          ctx.runs.updateRun(run.id, {
            status: 'failed',
            metrics: {
              message, trainingDiagnostic,
              authUrl: undefined,
              authAccountEmail: undefined,
            },
          });
        })
        .finally(async () => {
          try{if(!ctrl.pluginDisposing)await claim?.handle?.dispose();}finally{cleanupControl(run.id);}
        });
    } catch(error) {
      if (!controls.has(run.id) && ctx.runs.getRun(run.id)?.config.launchPending!==true)
        await claim?.handle?.dispose();
      throw error;
    } finally { attaching.delete(run.id); }
  };
}
