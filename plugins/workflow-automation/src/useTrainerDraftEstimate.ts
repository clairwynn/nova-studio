import { useCallback, useEffect, useRef, useState } from 'react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import { datasetSelectionKey, type TrainerDraft } from './trainerDraft.js';

export interface DraftCostInputs {
  datasetKey: string;
  hardware?: string;
  highMem?: boolean;
  learningRates: number[];
  loraRanks: number[];
  stepsList: number[];
}
interface Quote { source: TrainerDraft; key: string; cu: number }

const COST_FIELDS = [
  'resolution', 'batchSize', 'gradAccum', 'optimizer', 'scheduler', 'dtype', 'quantizeMode', 'quantize',
  'cacheTextEmbeddings', 'gradientCheckpointing', 'saveEvery', 'disableSampling', 'sampleEvery',
  'samplePrompts', 'seed', 'noiseScheduler', 'quantizeTe', 'resumeCheckpointPath', 'modelNameOrPath',
] as const;

const selectionKey = (inputs: DraftCostInputs, source: TrainerDraft) =>
  JSON.stringify([inputs.datasetKey, inputs.learningRates, inputs.loraRanks, inputs.stepsList, inputs.hardware ?? source.draft.hardware, inputs.highMem ?? source.draft.highMem]);

export function getUsableDraftCu(source: TrainerDraft | null, inputs: DraftCostInputs, quote: Quote | null = null): number | null {
  if (!source) return null;
  const key = selectionKey(inputs, source);
  if (quote?.source === source && quote.key === key) return quote.cu;
  const { draft } = source;
  const initial: DraftCostInputs = {
    datasetKey: datasetSelectionKey({ id: draft.datasetId, providerId: draft.datasetProviderId, name: '' }),
    learningRates: [draft.learningRate], loraRanks: [draft.loraRank], stepsList: [draft.steps],
  };
  return key === selectionKey(initial, source) ? source.estimatedCu : null;
}

export function useTrainerDraftEstimate(host: PluginClientHost) {
  const [quote, setQuote] = useState<Quote | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const cancel = useCallback(() => { pending.current?.abort(); pending.current = null; setBusy(false); }, []);
  useEffect(() => () => pending.current?.abort(), []);

  async function reestimate(source: TrainerDraft, inputs: DraftCostInputs): Promise<void> {
    if (pending.current || host.isPluginActive?.('stelaxis.trainer-studio') === false) return;
    const { draft } = source;
    const values = [...inputs.learningRates, ...inputs.loraRanks, ...inputs.stepsList];
    if (!inputs.datasetKey || !inputs.learningRates.length || !inputs.loraRanks.length || !inputs.stepsList.length
      || values.some((value) => !Number.isFinite(value) || value <= 0)) return;
    const config = {
      ...(draft.extraConfig && typeof draft.extraConfig === 'object' ? draft.extraConfig : {}),
      ...Object.fromEntries(COST_FIELDS.filter((key) => draft[key] !== undefined).map((key) => [key, draft[key]])),
      learningRate: Math.max(...inputs.learningRates),
      loraRank: Math.max(...inputs.loraRanks),
      steps: Math.max(...inputs.stepsList),
    };
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      const result = await host.fetchJson<{ estimatedCu: number; conflicts?: Array<{ severity?: string }> }>(
        '/api/plugins/stelaxis.trainer-studio/estimate',
        { method: 'POST', signal: controller.signal, body: JSON.stringify({
          engineId: draft.engineId, profileId: draft.profileId, recipeId: draft.recipeId, hardware: inputs.hardware ?? draft.hardware, highMem: inputs.highMem ?? draft.highMem, config,
        }) },
      );
      if (controller.signal.aborted || host.isPluginActive?.('stelaxis.trainer-studio') === false) return;
      if (!Number.isFinite(result.estimatedCu) || result.estimatedCu < 0 || result.conflicts?.some((item) => item.severity === 'error')) {
        host.toast('warning', '当前训练参数无法得出有效的 CU 估算');
        return;
      }
      setQuote({ source, key: selectionKey(inputs, source), cu: result.estimatedCu });
    } catch {
      if (!controller.signal.aborted) host.toast('error', '重新估算 CU 失败');
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(false); }
    }
  }

  return { getCost: (source: TrainerDraft | null, inputs: DraftCostInputs) => getUsableDraftCu(source, inputs, quote), reestimate, cancel, busy };
}
