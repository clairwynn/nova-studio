import path from 'node:path';
import type { PluginContext } from '@stelaxis/plugin-sdk';
import { getTrainerWorkload, readDeliveryChoices, TRAINER_PLUGIN_ID } from './comfySelections.js';
import { buildRemoteLoraPath } from './helpers.js';

export interface RecentTrainedLoraItem {
  runId: string; jobName: string; relPath: string; fileName: string;
  comfyImported: boolean; deliveredAt: number; index?: number; primary?: boolean;
}

const LIMIT = 20;

function normalizeDeliveredLoraRelPath(rawFile: string, outputRoot: string): string | null {
  const file = rawFile.trim();
  if (!file) return null;
  const rel = path.isAbsolute(file) ? path.relative(outputRoot, file) : file;
  const normalized = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized.toLowerCase().endsWith('.safetensors')) return null;
  try { buildRemoteLoraPath(normalized); return normalized; } catch { return null; }
}

export function createRecentLoraReader(ctx: PluginContext, getOutputRoot: () => string) {
  const legacy: RecentTrainedLoraItem[] = [];
  const hasCapabilityCatalog = typeof ctx.registry.getTrainingWorkload === 'function';
  if (!hasCapabilityCatalog) {
    ctx.events.on('train.artifact.delivered', (event) => {
      for (const file of event.loraFiles) {
        const relPath = normalizeDeliveredLoraRelPath(file, getOutputRoot());
        if (!relPath) continue;
        const idx = legacy.findIndex((item) => item.relPath.toLowerCase() === relPath.toLowerCase());
        if (idx >= 0) legacy.splice(idx, 1);
        legacy.unshift({
          runId: event.runId, jobName: event.jobName, relPath, fileName: path.posix.basename(relPath),
          comfyImported: event.comfyImported, deliveredAt: Date.now(),
        });
      }
      if (legacy.length > LIMIT) legacy.length = LIMIT;
    });
  }
  return {
    active: () => hasCapabilityCatalog ? Boolean(getTrainerWorkload(ctx)) : legacy.length > 0,
    read(): RecentTrainedLoraItem[] {
      if (!hasCapabilityCatalog) return legacy.map((item) => ({ ...item }));
      if (!getTrainerWorkload(ctx)) return [];
      return ctx.runs.listRuns({ kind: 'train', pluginId: TRAINER_PLUGIN_ID, limit: LIMIT })
        .flatMap((run) => {
          const state = (run.metrics as { deliveryState?: { comfyImported?: unknown; deliveredAt?: unknown } }).deliveryState;
          const deliveredAt = typeof state?.deliveredAt === 'string' ? Date.parse(state.deliveredAt) : run.updatedAt;
          return readDeliveryChoices(run, getOutputRoot()).map((choice) => ({
            ...choice, runId: run.id, jobName: run.title, fileName: path.posix.basename(choice.relPath),
            comfyImported: state?.comfyImported === true, deliveredAt: Number.isFinite(deliveredAt) ? deliveredAt : run.updatedAt,
          }));
        })
        .sort((a, b) => b.deliveredAt - a.deliveredAt || Number(b.primary) - Number(a.primary) || (a.index ?? 0) - (b.index ?? 0))
        .slice(0, LIMIT);
    },
  };
}

