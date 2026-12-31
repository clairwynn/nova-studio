import path from 'node:path';
import type { ArchiveArtifactTargets, ComputeProvider, ComputeSession, PluginContext, RunRecord, StorageCloudProvider } from '@stelaxis/plugin-sdk';
import type { WeightFingerprint } from './artifactPolicy.js';
import type { DeliveryArchiveTargetsConfig, DeliveryTargetFailure, DeliveryTargetId } from './delivery.js';
import { createFrozenArchiveCopy, pathsOverlap, rmSafe } from './deliveryFiles.js';
import { syncOutputsToDrive } from './driveSync.js';
import { redactManifestText, type RunManifestArtifactEntry, type SecretInputList } from './manifestRedaction.js';
import type { ActiveRunControl } from './monitor.js';
import { scriptWeightsFor } from './v3/scriptArtifacts.js';

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
function pickStr(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

interface TargetExecEnv {
  ctx: PluginContext; run: RunRecord; ctrl: ActiveRunControl; jobName: string; safeJobName: string;
  localOutputDir: string; remoteOutputDir?: string; driveOutputDir?: string; provider?: ComputeProvider | null;
  session?: ComputeSession | null; storageProvider?: StorageCloudProvider | null; extTargets: DeliveryArchiveTargetsConfig;
  secrets: SecretInputList; resumeFp: WeightFingerprint | null; manifestSha256?: string; verifiedFiles: readonly RunManifestArtifactEntry[]; expectedWeights?: readonly RunManifestArtifactEntry[]; filterVerifiedWeights?: (candidates: readonly string[]) => string[];
}
export function resolveExternalTargets(run: RunRecord, localOutputDir: string, safeJobName: string, ov?: DeliveryArchiveTargetsConfig): DeliveryArchiveTargetsConfig {
  const [cfg, tCfg, extra] = [isRec(run.config) ? run.config : {}, isRec(run.config?.archiveTargets) ? run.config.archiveTargets : {}, isRec(run.config?.extraConfig) ? run.config.extraConfig : {}];
  const rawLocal = ov?.storageLocalDir?.trim() || pickStr(tCfg, ['storageLocalDir', 'localOutputDir']) || pickStr(cfg, ['storageLocalDir', 'archiveLocalDir']) || pickStr(extra, ['storageLocalDir', 'archiveLocalDir']);
  const storageLocalDir = rawLocal && !pathsOverlap(localOutputDir, rawLocal) && !pathsOverlap(localOutputDir, path.join(rawLocal, safeJobName)) ? rawLocal : undefined;
  const comfyLoraDir = ov?.comfyLoraDir?.trim() || pickStr(tCfg, ['comfyLoraDir']) || pickStr(cfg, ['comfyLoraDir']) || pickStr(extra, ['comfyLoraDir']);
  const cloudDriveSubdir = ov?.cloudDriveSubdir?.trim() || pickStr(tCfg, ['cloudDriveSubdir']) || pickStr(cfg, ['cloudDriveSubdir']) || pickStr(extra, ['cloudDriveSubdir']);
  return { ...(storageLocalDir ? { storageLocalDir } : {}), ...(comfyLoraDir ? { comfyLoraDir } : {}), ...(cloudDriveSubdir ? { cloudDriveSubdir } : {}) };
}
export async function runExternalTargets(targets: readonly DeliveryTargetId[], env: TargetExecEnv): Promise<{
  completed: DeliveryTargetId[]; failed: DeliveryTargetFailure[]; comfyImported: boolean; driveReadbackVerified?: boolean; driveFlushFailed?: boolean;
}> {
  const [completed, failed]: [DeliveryTargetId[], DeliveryTargetFailure[]] = [[], []];
  let [comfyImported, driveReadbackVerified, driveFlushFailed]: [boolean, boolean | undefined, boolean | undefined] = [false, undefined, undefined];
  let externalStage: string | undefined;
  try {
    for (const target of targets) {
      if (env.ctrl.cancelled || env.ctrl.abort.signal.aborted) { failed.push({ target, error: '任务已取消，归档中止' }); continue; }
      if (target === 'remote_drive') {
        if (!env.provider || !env.session || !env.remoteOutputDir || !env.driveOutputDir) { failed.push({ target, error: '云端会话或 Drive 目录不可用，无法执行远端 Drive 同步' }); continue; }
        const dRes = await syncOutputsToDrive({ ctx: env.ctx, run: env.run, ctrl: env.ctrl, provider: env.provider, session: env.session, remoteOutputDir: env.remoteOutputDir, useDrive: true, driveOutputDir: env.driveOutputDir, resumeInputFingerprint: env.resumeFp, expectedWeights: env.expectedWeights, filterVerifiedWeights: env.filterVerifiedWeights, secrets: env.secrets });
        driveReadbackVerified = dRes.readbackVerified; driveFlushFailed = dRes.flushFailed;
        if (dRes.syncedDrive) completed.push('remote_drive'); else failed.push({ target: 'remote_drive', error: dRes.failureReason || 'Drive 同步或最终刷新失败' });
        continue;
      }
      if (!env.storageProvider) { failed.push({ target, error: '未启用 storage-cloud 插件，无法完成必需外部归档目标' }); continue; }
      if(target==='comfy_lora'){
        const scripts=scriptWeightsFor(env.run,env.remoteOutputDir??'');
        if(scripts instanceof Error||scripts.size){
          failed.push({target,error:'脚本生成的附加格式未确认为 LoRA，不自动导入 ComfyUI'});continue;
        }
      }
      const reqTargets: ArchiveArtifactTargets = {};
      if (target === 'storage_local' || target === 'comfy_lora') {
        const dir = target === 'storage_local' ? env.extTargets.storageLocalDir : env.extTargets.comfyLoraDir;
        const dstSub = target === 'storage_local' ? env.safeJobName : path.join('stelaxis', env.safeJobName);
        if (!dir || pathsOverlap(env.localOutputDir, dir) || pathsOverlap(env.localOutputDir, path.join(dir, dstSub))) { failed.push({ target, error: `${target} 目标未配置或与 localOutputDir 重叠，已拒绝归档` }); continue; }
        if (target === 'storage_local') reqTargets.localOutputDir = dir; else reqTargets.comfyLoraDir = dir;
      } else if (env.extTargets.cloudDriveSubdir) { reqTargets.cloudDriveSubdir = env.extTargets.cloudDriveSubdir; }
      else { failed.push({ target, error: 'cloud_drive 子目录未配置' }); continue; }
      try {
        if (!env.manifestSha256) throw new Error('缺少冻结清单摘要，无法归档');
        externalStage ??= await createFrozenArchiveCopy(env.localOutputDir, env.run.id, env.manifestSha256, env.verifiedFiles);
        const res = await env.storageProvider.archiveArtifacts({
          localArtifactDir: externalStage, runId: env.run.id, jobName: env.jobName, targets: reqTargets,
        });
        if (res.ok && Array.isArray(res.destinations) && res.destinations.length > 0) { completed.push(target); if (target === 'comfy_lora') comfyImported = true; }
        else { failed.push({ target, error: res.error || `外部目标 ${target} 归档失败` }); }
      } catch (err) { failed.push({ target, error: errMsg(err) }); }
    }
  } finally { if (externalStage) rmSafe(externalStage); }
  return { completed, failed: failed.map((item) => ({ ...item, error: redactManifestText(item.error, env.secrets) })), comfyImported, driveReadbackVerified, driveFlushFailed };
}

