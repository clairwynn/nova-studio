import type { ComputeProvider, ComputeSession, PluginContext, PluginHttpResponse, RunRecord } from '@stelaxis/plugin-sdk';
import type { createComfyRunner } from './comfyRunner.js';
import { v3, type Fleet } from './fleet.js';
import { buildInvalidTargetResponse, INVALID_BODY_ERROR, lookupPluginComfyRun, type ParsedTargetRunId } from './comfyTargetGuard.js';
import { ControlRequestBodySchema } from './comfyRouteSchemas.js';
import { validateRelativePathsInput } from './comfyScripts.js';
import { ensureLinksActive, prepareDeliveredLora, uploadDeliveredLora, type PreparedDelivery } from './comfySelections.js';
import { parseDeliverySelection } from './comfySelectionTypes.js';

type Target={ok:true;run:RunRecord;session:ComputeSession;provider:ComputeProvider}|{ok:false;response:PluginHttpResponse};

export function registerCompatAssets(ctx:PluginContext,runner:ReturnType<typeof createComfyRunner>,fleet:Fleet,
  resolveRunningTarget:(target:Extract<ParsedTargetRunId,{ok:true}>)=>Target){
  ctx.registerRoute({
    method: 'POST', path: '/sync-lora',
    handler: async (req) => {
      const parsedBody = ControlRequestBodySchema.safeParse(req.body);
      if (!parsedBody.success) return buildInvalidTargetResponse(parsedBody.error.issues[0]?.message ?? INVALID_BODY_ERROR);
      const target = resolveRunningTarget(parsedBody.data.target);
      if (!target.ok) return target.response;
      const execute=async()=>{
        const body = parsedBody.data.body;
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
      };
      if(v3(target.run))return fleet.withBusy(fleet.get(target.run.id),execute);
      return execute();
    },
  });

  ctx.registerRoute({
    method: 'POST', path: '/sync-assets',
    handler: async (req) => {
      const parsedBody = ControlRequestBodySchema.safeParse(req.body);
      if (!parsedBody.success) return buildInvalidTargetResponse(parsedBody.error.issues[0]?.message ?? INVALID_BODY_ERROR);
      const target = resolveRunningTarget(parsedBody.data.target);
      if (!target.ok) return target.response;
      const execute=async()=>{
        const body = parsedBody.data.body;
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
      };
      if(v3(target.run))return fleet.withBusy(fleet.get(target.run.id),execute);
      return execute();
    },
  });

}
