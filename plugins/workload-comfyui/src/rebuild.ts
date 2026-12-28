import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import { ComfyPresetSchema, type ComfyPreset } from './comfyPresets.js';
import type { LaunchPlan } from './launchPlan.js';
import { resolveWorkflowFiles } from './localDesktopReader.js';
import { relative } from './workflowInspection.js';
import { sameSession } from './sessionIdentity.js';
import { sha } from './remote.js';

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const identity = (hashes: Record<string,string>) => hash(JSON.stringify(Object.entries(hashes).sort(([a],[b]) => a.localeCompare(b))));
const shape = z.object({
  version: z.literal(1), workflows: z.record(z.string(), sha), selection: sha, preset: z.unknown(),
}).strict();
export interface Frozen { root: string; preset: ComfyPreset; hashes: Record<string,string>; selection: string; }

function selection(p: LaunchPlan) {
  const models = p.report.models.filter(m => m.state === 'source' || m.state === 'local').map(m =>
    [m.folder, m.file, m.sourceId, m.identity, m.local?.sha256, m.local?.id]);
  return hash(JSON.stringify([p.local, models, p.req.deliverySelection, p.req.storageFavoriteIdentity, p.req.cloudModelAssets]));
}
function folder(ctx: PluginContext, hashes: Record<string,string>) {
  return path.resolve(ctx.dataDir, 'launch-workflows', identity(hashes));
}
function verifyFolder(root: string, hashes: Record<string,string>) {
  if (!Object.keys(hashes).length) return;
  if (fs.realpathSync.native(root) !== root) throw new Error('工作流快照目录不完整');
  const all = resolveWorkflowFiles(root, true);
  if (all.length !== Object.keys(hashes).length || all.some(f => fs.realpathSync.native(f.fullPath) !== f.fullPath ||
      f.sizeBytes > 16*1024**2 || hash(fs.readFileSync(f.fullPath)) !== hashes[f.relPath])) throw new Error('启动工作流快照已变化');
}

/** Private, content-addressed copies. The run record contains names and hashes only. */
export function freezeSelection(ctx: PluginContext, p: LaunchPlan, signal: AbortSignal, old?: Frozen) {
  const workflows = p.report.workflowHashes;
  const root = folder(ctx,workflows);
  const digest = selection(p);
  if (old && (old.selection !== digest || identity(old.hashes) !== identity(workflows))) {
    throw new Error('原模型、LoRA 或文件选择已变化，请返回启动页重新核对');
  }
  if (p.report.workflowFiles.length && !fs.existsSync(root)) {
    const parent = path.dirname(root);
    fs.mkdirSync(parent, { recursive:true });
    if (fs.realpathSync.native(parent)!==parent) throw new Error('工作流备份目录不能使用链接');
    const stage = path.join(parent,'.stage-' + randomUUID());
    fs.mkdirSync(stage);
    try {
      for (const file of resolveWorkflowFiles(p.folders.workflows, p.report.workflowFiles)) {
        signal.throwIfAborted();
        const name = relative(file.relPath);
        const target = path.join(stage,...name.split('/'));
        if (file.sizeBytes>16*1024**2 || fs.realpathSync.native(file.fullPath)!==file.fullPath) throw new Error('工作流已移动');
        const raw = fs.readFileSync(file.fullPath);
        if (hash(raw)!==workflows[file.relPath]) throw new Error('体检后工作流已改动');
        fs.mkdirSync(path.dirname(target),{recursive:true});
        fs.writeFileSync(target,raw,{flag:'wx',mode:0o600,flush:true});
      }
      verifyFolder(stage,workflows);
      fs.renameSync(stage,root);
    } finally {
      if (fs.existsSync(stage) && path.dirname(stage)===parent && fs.realpathSync.native(stage)===stage) {
        fs.rmSync(stage,{recursive:true,force:true});
      }
    }
  }
  verifyFolder(root,workflows);
  if (p.report.workflowFiles.length) p.folders.workflows=root;
  const preset: ComfyPreset={ ...p.preset,comfyRef:p.plan.ref,customNodes:p.plan.nodes,extraPipPackages:p.plan.extra,
    recommendedCloudAssets:undefined };
  return {version:1 as const,workflows,selection:digest,preset};
}

export async function frozenSelection(ctx: PluginContext, old: RunRecord, signal: AbortSignal): Promise<Frozen> {
  if (old.pluginId!==ctx.pluginId || old.kind!=='comfyui' || old.status!=='failed' || old.legacyReadOnly) {
    throw new Error('仅能重建本插件已中断的实例');
  }
  const data=shape.safeParse(old.config.__frozen);
  if (!data.success) throw new Error('此记录没有可核实的启动快照，请在启动页重新选择');
  const preset=ComfyPresetSchema.parse(data.data.preset);
  if (preset.id!==old.config.presetId) throw new Error('环境预设标识不一致');
  const root=folder(ctx,data.data.workflows);
  verifyFolder(root,data.data.workflows);
  if (old.session) {
    const provider=ctx.registry.getComputeProvider(old.providerId);
    const status=await provider?.getOverview({bypassCache:true});
    signal.throwIfAborted();
    if (!status?.connected || !status.sessionsFresh ||
        status.sessions.some(s=>s.status!=='stopped' && sameSession(s,old.session!))) {
      throw new Error('原会话可能仍在运行，未申请新卡');
    }
  }
  return {root,preset,hashes:data.data.workflows,selection:data.data.selection};
}
